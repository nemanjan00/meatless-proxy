import { UnavailableError } from '@mp/core'
import { callTools, reply, type ChatMessage, type ModelRequest, type RecordedRequest } from '@mp/model'
import { LOADED_TOOLS_META } from '@mp/tools'
import { describe, expect, it } from 'vitest'
import { harness } from './harness.ts'

/** Tools whose name starts with `rare.` wait to be loaded. */
const onDemand = () => (n: string) => n.startsWith('rare.')
const TOOLSET = ['common.read', 'loader.load', 'rare.alpha', 'rare.beta', 'zed.write']

const setup = (script: Parameters<typeof harness>[0], extra: Parameters<typeof harness>[1] = {}) => {
  const h = harness(script, { onDemand, ...extra })
  h.tool({ name: 'common.read' }, async () => ({ output: 'read' }))
  h.tool({ name: 'zed.write' }, async () => ({ output: 'written' }))
  h.tool({ name: 'rare.alpha' }, async () => ({ output: 'alpha' }))
  h.tool({ name: 'rare.beta' }, async () => ({ output: 'beta' }))
  // A stand-in for tools.load: adds the names to the session's meta, as the stdlib does.
  h.tool({ name: 'loader.load', effect: 'idempotent' }, async (a, ctx) => {
    const s = await h.sessions.require(ctx.sessionId)
    const have = (s.data.meta?.[LOADED_TOOLS_META] as string[] | undefined) ?? []
    await h.sessions.update(s.id, { meta: { ...(s.data.meta ?? {}), [LOADED_TOOLS_META]: [...have, ...(a.names as string[])] } })
    return { output: { loaded: a.names } }
  })
  return h
}

const offered = (c: RecordedRequest | undefined) => c?.tools?.map((t) => t.function.name) ?? []
/** A request's messages as the provider would see them, without the breakpoints (they move every step). */
const plain = (c: RecordedRequest) => c.messages.map(({ cache: _cache, ...m }: ChatMessage) => m)
const marks = (c: RecordedRequest) => c.messages.flatMap((m, i) => (m.cache ? [i] : []))

describe('prompt cache: the tool list', () => {
  it('appends a tool loaded mid-run, so every request is the previous one plus what the step added', async () => {
    const h = setup([
      callTools([{ name: 'common__read', id: 'c1' }]),
      // rare.alpha sorts before common.read and loader.load: the registry's order put it first.
      callTools([{ name: 'loader__load', id: 'c2', args: { names: ['rare.alpha'] } }]),
      callTools([{ name: 'rare__alpha', id: 'c3' }]),
      callTools([{ name: 'zed__write', id: 'c4' }]),
      reply('done'),
    ])
    const s = await h.session(TOOLSET)
    expect((await h.runner.execute((await h.start(s.id)).id)).status).toBe('completed')
    const calls = h.model.calls
    expect(offered(calls[0])).toEqual(['common__read', 'loader__load', 'zed__write'])
    expect(offered(calls[2])).toEqual(['common__read', 'loader__load', 'zed__write', 'rare__alpha'])
    for (let i = 1; i < calls.length; i++) {
      // The tools: the previous list, then any new ones at the end.
      expect(offered(calls[i]).slice(0, offered(calls[i - 1]).length)).toEqual(offered(calls[i - 1]))
      expect(JSON.stringify(calls[i]!.tools!.slice(0, offered(calls[i - 1]).length))).toBe(JSON.stringify(calls[i - 1]!.tools))
      // The messages: the previous request's, byte for byte, then the step's.
      const prev = plain(calls[i - 1]!)
      expect(JSON.stringify(plain(calls[i]!).slice(0, prev.length))).toBe(JSON.stringify(prev))
    }
  })

  it('keeps the order in the next run, after a resume and in a fork; a tool taken away leaves the rest in place', async () => {
    let fail = true
    let toolset: string[] | undefined
    const h = setup(
      (req: ModelRequest, i: number) => {
        const last = String(req.messages.at(-1)?.content ?? '')
        if (i === 0) return callTools([{ name: 'loader__load', id: 'c1', args: { names: ['rare.beta', 'rare.alpha'] } }])
        // The provider is down once after the load: the run is retried from its journal.
        if (i === 1 && fail) {
          fail = false
          return new UnavailableError('provider down')
        }
        if (last.includes('later')) return reply('later done')
        return reply('done')
      },
      { currentToolset: async () => toolset },
    )
    const s = await h.session(TOOLSET)
    const run = await h.start(s.id)
    await expect(h.runner.execute(run.id)).rejects.toThrow('provider down')
    expect((await h.runner.execute(run.id)).status).toBe('completed')
    const after = ['common__read', 'loader__load', 'zed__write', 'rare__alpha', 'rare__beta']
    // The failed call and its retry offer the same list, as does the next run.
    expect(offered(h.model.calls[1])).toEqual(after)
    expect(offered(h.model.calls[2])).toEqual(after)
    expect((await h.sessions.requireRun(run.id)).data.toolOrder).toEqual([
      'common.read',
      'loader.load',
      'zed.write',
      'rare.alpha',
      'rare.beta',
    ])
    await h.runner.execute((await h.start(s.id, 'later')).id)
    expect(offered(h.model.calls.at(-1))).toEqual(after)
    // A fork (with its parent's loaded tools, as sessions.fork copies them) starts with its parent's order.
    const fork = await h.sessions.fork(s.id, { title: 'fork' })
    await h.sessions.update(fork.id, { meta: { [LOADED_TOOLS_META]: ['rare.alpha', 'rare.beta'] } })
    await h.runner.execute((await h.start(fork.id, 'later')).id)
    expect(offered(h.model.calls.at(-1))).toEqual(after)
    // A tool taken away from the toolset: the others keep their places.
    toolset = TOOLSET.filter((n) => n !== 'loader.load')
    await h.runner.execute((await h.start(s.id, 'later')).id)
    expect(offered(h.model.calls.at(-1))).toEqual(['common__read', 'zed__write', 'rare__alpha', 'rare__beta'])
  })

  it('keeps offering a tool taken away mid-run until the run ends', async () => {
    let denied = false
    const h = setup([callTools([{ name: 'common__read', id: 'c1' }]), reply('done'), reply('next run')], {
      toolListsFor: async () => ({ allow: ['**'], deny: denied ? ['zed.write'] : [] }),
    })
    // The employee loses zed.write while the run works.
    h.tools.unregister('common.read')
    h.tool({ name: 'common.read' }, async () => {
      denied = true
      return { output: 'read' }
    })
    const s = await h.session(TOOLSET)
    await h.runner.execute((await h.start(s.id)).id)
    expect(offered(h.model.calls[0])).toEqual(['common__read', 'loader__load', 'zed__write'])
    expect(offered(h.model.calls[1])).toEqual(['common__read', 'loader__load', 'zed__write'])
    // The next run offers what the employee may use now.
    await h.runner.execute((await h.start(s.id)).id)
    expect(offered(h.model.calls[2])).toEqual(['common__read', 'loader__load'])
  })
})

describe('prompt cache: breakpoints', () => {
  it('marks the run base, the end of the previous step’s prompt and the newest message: at most three per request', async () => {
    const h = setup([
      callTools([{ name: 'common__read', id: 'c1' }]),
      callTools([
        { name: 'common__read', id: 'c2' },
        { name: 'zed__write', id: 'c3' },
      ]),
      callTools([{ name: 'loader__load', id: 'c4', args: { names: ['rare.beta'] } }]),
      reply('done'),
      reply('second run'),
    ])
    const s = await h.session(TOOLSET)
    await h.runner.execute((await h.start(s.id)).id)
    await h.runner.execute((await h.start(s.id, 'again')).id)
    const calls = h.model.calls
    for (const [i, c] of calls.entries()) {
      const m = marks(c)
      expect(m.length).toBeLessThanOrEqual(3)
      // The newest message always carries one, so the next step reads this whole prompt from the cache.
      expect(m.at(-1)).toBe(c.messages.length - 1)
      if (i > 0 && i < 4) {
        // This step's prompt has a breakpoint where the previous step's ended: an exact hit on what it wrote.
        expect(m).toContain(calls[i - 1]!.messages.length - 1)
      }
    }
    // The first run's base is its first message: marked once.
    expect(marks(calls[0]!)).toEqual([0, 1])
    expect(marks(calls[1]!)).toEqual([0, 1, 3])
    // Two results in one step: still one breakpoint where the previous prompt ended, one at the end.
    expect(marks(calls[2]!)).toEqual([0, 3, 6])
    // The second run: its base, the first run's last prompt, and its own request.
    const last = calls[4]!
    expect(last.messages.at(-1)!.content).toBe('again')
    expect(marks(last)).toHaveLength(3)
    expect(marks(last)).toContain(calls[3]!.messages.length - 1)
  })
})
