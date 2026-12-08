import type { Json } from '@mp/core'
import { callTools, reply } from '@mp/model'
import type { ToolResultContent } from '@mp/sessions'
import type { NestedCallResult } from '@mp/tools'
import { describe, expect, it } from 'vitest'
import { afterToolCall, beforeToolCall } from '../src/index.ts'
import { harness } from './harness.ts'

/** Code mode at the runner: a tool (standing in for code.run) that calls other tools through `ctx.nested`. */
describe('tool calls made from inside a tool call', () => {
  const setup = async (calls: { name: string; args?: unknown }[], refuse?: (name: string) => string | undefined) => {
    const h = harness([callTools([{ id: 'call_outer', name: 'outer' }]), reply('done')])
    const got: NestedCallResult[] = []
    let inner: unknown = 'unset'
    h.tool({ name: 'outer', effect: 'non_idempotent' }, async (_a, ctx) => {
      for (const c of calls)
        got.push(await ctx.nested!.call(c.name, c.args ?? {}, refuse ? { refuse: (d) => refuse(d.name) } : {}))
      return { output: { made: got.length, available: (await ctx.nested!.available()).map((d) => d.name) } }
    })
    h.tool({ name: 'data.read' }, async (a, ctx) => {
      inner = ctx.nested
      return { output: { echo: a as Json, token: ctx.secrets.TOKEN ?? null } }
    })
    h.tool({ name: 'flow.end' }, async () => ({ output: 'ending', control: [{ type: 'end', status: 'completed', output: 'x' }] }))
    h.tool({ name: 'other.tool' }, async () => ({ output: 'never offered' }))
    h.tool({ name: 'data.secret', secrets: ['TOKEN'] }, async (_a, ctx) => ({ output: `token ${ctx.secrets.TOKEN}` }))
    await h.secrets.set('TOKEN', 'sk-test-nested-0001', { type: 'global' })
    const session = await h.session(['outer', 'data.read', 'flow.end', 'data.secret'])
    const run = await h.start(session.id)
    return { h, got, run, session, inner: () => inner }
  }

  it('run through the same path, are recorded beside the history and never nest further', async () => {
    const seen: { name: string; nestedIn?: string }[] = []
    const s = await setup([
      { name: 'data.read', args: { q: 1 } },
      { name: 'data__read', args: { q: 2 } },
    ])
    s.h.hooks.on(beforeToolCall, async ({ tool, nestedIn }) => {
      seen.push({ name: tool.name, ...(nestedIn ? { nestedIn } : {}) })
      return undefined
    })
    await s.h.runner.execute(s.run.id)
    expect(seen).toEqual([
      { name: 'outer' },
      { name: 'data.read', nestedIn: 'call_outer' },
      { name: 'data.read', nestedIn: 'call_outer' },
    ])
    expect(s.got.map((g) => [g.callId, g.name, g.output])).toEqual([
      ['call_outer.1', 'data.read', { echo: { q: 1 }, token: null }],
      ['call_outer.2', 'data.read', { echo: { q: 2 }, token: null }],
    ])
    expect(s.inner()).toBeUndefined()
    const run = await s.h.sessions.requireRun(s.run.id)
    expect(run.data).toMatchObject({ state: 'completed', nestedCalls: 2 })
    const history = await s.h.sessions.runHistory(s.run.id)
    expect(history.map((e) => e.kind)).toEqual(['system', 'user', 'assistant', 'tool_result', 'assistant'])
    const out = history[3]!
    expect((out.content as unknown as ToolResultContent).output).toMatchObject({
      made: 2,
      available: ['outer', 'data.read', 'flow.end', 'data.secret'],
    })
    const aside = await s.h.sessions.asideOf(history[2]!.id)
    expect(aside.map((e) => e.id).at(-1)).toBe(out.meta.nestedTip)
    expect(aside.map((e) => e.meta.args)).toEqual([{ q: 1 }, { q: 2 }])
  })

  it('refuse unknown tools, tools outside the toolset and what the caller’s gate refuses, without running them', async () => {
    const s = await setup([{ name: 'data.raed' }, { name: 'other.tool' }, { name: 'data.read' }], (name) =>
      name === 'data.read' ? 'not from here' : undefined,
    )
    await s.h.runner.execute(s.run.id)
    expect(s.got.map((g) => (g.output as { error: string }).error)).toEqual([
      'unknown tool data.raed',
      'tool other.tool is not available in this session',
      'not from here',
    ])
    expect(s.got.every((g) => g.isError)).toBe(true)
    expect(s.inner()).toBe('unset')
  })

  it('ignore control signals, redact secrets, and tell afterToolCall they are nested', async () => {
    const s = await setup([{ name: 'flow.end' }, { name: 'data.secret' }])
    const after: (string | undefined)[] = []
    s.h.hooks.onTransform(afterToolCall, async (p) => {
      after.push(p.nestedIn)
      return p
    })
    await s.h.runner.execute(s.run.id)
    const run = await s.h.sessions.requireRun(s.run.id)
    // The end signal of the nested call didn't end the run: the model's own reply did.
    expect(run.data.result?.output).toBe('done')
    expect(s.got[1]!.output).toBe('token [secret]')
    expect(after).toEqual(['call_outer', 'call_outer', undefined])
  })
})
