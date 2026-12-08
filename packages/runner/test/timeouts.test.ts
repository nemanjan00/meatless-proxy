import type { Json } from '@mp/core'
import { callTools, reply } from '@mp/model'
import type { ToolResultContent } from '@mp/sessions'
import type { NestedCallResult } from '@mp/tools'
import { describe, expect, it } from 'vitest'
import { DEFAULT_TOOL_TIMEOUT_MS, timedOutResult, toolTimeoutOf } from '../src/index.ts'
import { harness } from './harness.ts'

const never = () => new Promise<never>(() => {})
/** Resolves when the signal aborts, with its reason. */
const aborted = (signal: AbortSignal) =>
  new Promise<unknown>((resolve) => signal.addEventListener('abort', () => resolve(signal.reason), { once: true }))
const outputOf = async (h: ReturnType<typeof harness>, runId: string, i = 3) =>
  ((await h.sessions.runHistory(runId))[i]!.content as unknown as ToolResultContent).output as Record<string, Json>

describe('tool call timeouts', () => {
  it('end a hung call with a "timed out" error and abort its signal, and the run goes on', async () => {
    const h = harness([callTools([{ id: 'c1', name: 'slow.read' }]), reply('done')], { toolTimeoutMs: 50 })
    let signalled: unknown
    h.tool({ name: 'slow.read' }, async (_a, ctx) => {
      void aborted(ctx.signal).then((r) => {
        signalled = r
      })
      expect(ctx.timeoutMs).toBe(50)
      return never()
    })
    const run = await h.start((await h.session(['slow.read'])).id)
    const t0 = Date.now()
    await h.runner.execute(run.id)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect((await h.sessions.requireRun(run.id)).data.state).toBe('completed')
    const out = await outputOf(h, run.id)
    expect(out).toMatchObject({ error: 'slow.read timed out after 0.1 s', code: 'timeout' })
    expect(out.uncertain).toBeUndefined()
    expect(String(signalled)).toContain('timed out')
  })

  it('mark a non-idempotent call that timed out as uncertain; an idempotent one as safe to retry', async () => {
    const h = harness(
      [
        callTools([
          { id: 'c1', name: 'ticket.create' },
          { id: 'c2', name: 'ticket.update' },
        ]),
        reply('done'),
      ],
      {
        toolTimeoutMs: 30,
      },
    )
    h.tool({ name: 'ticket.create', effect: 'non_idempotent' }, async () => never())
    h.tool({ name: 'ticket.update', effect: 'idempotent' }, async () => never())
    const run = await h.start((await h.session(['ticket.create', 'ticket.update'])).id)
    await h.runner.execute(run.id)
    const create = await outputOf(h, run.id, 3)
    expect(create).toMatchObject({ code: 'timeout', uncertain: true })
    expect(String(create.note)).toContain('may or may not have happened')
    const update = await outputOf(h, run.id, 4)
    expect(update.uncertain).toBeUndefined()
    expect(String(update.note)).toContain('Safe to try again')
  })

  it("respect a tool's own longer limit, and tools exempt from it", async () => {
    const h = harness(
      [
        callTools([
          { id: 'c1', name: 'build.run' },
          { id: 'c2', name: 'flow.wait' },
          { id: 'c3', name: 'quick.read' },
        ]),
        reply('done'),
      ],
      { toolTimeoutMs: 30 },
    )
    const late = (ms: number, v: string) => new Promise<{ output: Json }>((r) => setTimeout(() => r({ output: v }), ms))
    h.tool({ name: 'build.run', timeoutMs: 1000 }, async (_a, ctx) => {
      expect(ctx.timeoutMs).toBe(1000)
      return late(120, 'built')
    })
    h.tool({ name: 'flow.wait', timeoutMs: 'none' }, async (_a, ctx) => {
      expect(ctx.timeoutMs).toBeUndefined()
      return late(120, 'waited')
    })
    h.tool({ name: 'quick.read' }, async () => late(120, 'too late'))
    const run = await h.start((await h.session(['build.run', 'flow.wait', 'quick.read'])).id)
    await h.runner.execute(run.id)
    expect(await outputOf(h, run.id, 3)).toBe('built')
    expect(await outputOf(h, run.id, 4)).toBe('waited')
    expect(await outputOf(h, run.id, 5)).toMatchObject({ code: 'timeout' })
  })

  it('apply to calls made from code: the nested call times out, the outer call goes on', async () => {
    const h = harness([callTools([{ id: 'call_outer', name: 'outer' }]), reply('done')], { toolTimeoutMs: 40 })
    const got: NestedCallResult[] = []
    let innerSignal: AbortSignal | undefined
    h.tool({ name: 'outer', effect: 'non_idempotent', timeoutMs: 5000 }, async (_a, ctx) => {
      got.push(await ctx.nested!.call('slow.search', {}))
      got.push(await ctx.nested!.call('fast.read', {}))
      return { output: { made: got.length } }
    })
    h.tool({ name: 'slow.search' }, async (_a, ctx) => {
      innerSignal = ctx.signal
      return never()
    })
    h.tool({ name: 'fast.read' }, async () => ({ output: 'ok' }))
    const run = await h.start((await h.session(['outer', 'slow.search', 'fast.read'])).id)
    await h.runner.execute(run.id)
    expect(got[0]).toMatchObject({ name: 'slow.search', isError: true, output: { code: 'timeout' } })
    expect(String((got[0]!.output as Record<string, Json>).error)).toContain('slow.search timed out after')
    expect(innerSignal?.aborted).toBe(true)
    expect(got[1]).toMatchObject({ name: 'fast.read', output: 'ok' })
    expect(await outputOf(h, run.id)).toEqual({ made: 2 })
  })

  it('turned off (0), a call may take as long as it likes', async () => {
    const h = harness([callTools([{ id: 'c1', name: 'slow.read' }]), reply('done')], { toolTimeoutMs: 0 })
    h.tool({ name: 'slow.read' }, async () => new Promise((r) => setTimeout(() => r({ output: 'fine' }), 60)))
    const run = await h.start((await h.session(['slow.read'])).id)
    await h.runner.execute(run.id)
    expect(await outputOf(h, run.id)).toBe('fine')
  })

  it('pick the limit and word the result', () => {
    expect(toolTimeoutOf({}, DEFAULT_TOOL_TIMEOUT_MS)).toBe(120_000)
    expect(toolTimeoutOf({ timeoutMs: 900_000 }, 120_000)).toBe(900_000)
    expect(toolTimeoutOf({ timeoutMs: 'none' }, 120_000)).toBeUndefined()
    expect(toolTimeoutOf({}, 0)).toBeUndefined()
    expect(toolTimeoutOf({ timeoutMs: 5000 }, 0)).toBe(5000)
    expect(timedOutResult({ name: 'mcp.slack.search', effect: 'read' }, 120_000)).toMatchObject({
      isError: true,
      output: { error: 'mcp.slack.search timed out after 120 s', code: 'timeout' },
    })
  })
})
