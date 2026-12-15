import { type Json, type LogLine, memoryLogger, UnavailableError } from '@mp/core'
import { callTools, reply } from '@mp/model'
import { describe, expect, it } from 'vitest'
import { errorText, LOGGED_ERROR_CHARS } from '../src/runner.ts'
import { harness } from './harness.ts'

const named = (lines: LogLine[], msg: string) => lines.filter((l) => l.msg === msg)

describe('run logs', () => {
  const setup = (script: Parameters<typeof harness>[0]) => {
    const lines: LogLine[] = []
    const h = harness(script, { logger: memoryLogger(lines) })
    h.tool({ name: 'data.read' }, async () => ({ output: { rows: 3 } }))
    h.tool({ name: 'data.write', effect: 'non_idempotent' }, async () => ({
      output: { error: `no such table ${'x'.repeat(400)}` },
      isError: true,
    }))
    return { h, lines }
  }

  it('log each failed call with its tool and the start of its error, never its arguments', async () => {
    const { h, lines } = setup([
      callTools([
        { id: 'call_r', name: 'data.read' },
        { id: 'call_w', name: 'data.write', args: { note: 'lunch anyone?' } },
      ]),
      reply('done'),
    ])
    const s = await h.session(['data.read', 'data.write'])
    const run = await h.start(s.id)
    expect((await h.runner.execute(run.id)).status).toBe('completed')

    const failed = named(lines, 'tool call failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.fields).toMatchObject({ runId: run.id, sessionId: s.id, tool: 'data.write', callId: 'call_w' })
    expect(String(failed[0]!.fields.error)).toMatch(/^no such table x+ … x+$/)
    expect(String(failed[0]!.fields.error)).toHaveLength(LOGGED_ERROR_CHARS + 3)
    expect(JSON.stringify(lines)).not.toContain('lunch anyone?')
  })

  it('end with one line that sums up the run: model calls, tool calls, failures and the busiest tools', async () => {
    const { h, lines } = setup([
      callTools([{ name: 'data.read' }, { name: 'data.read' }]),
      callTools([{ name: 'data.write' }, { name: 'nope.tool' }]),
      reply('done'),
    ])
    const s = await h.session(['data.read', 'data.write'])
    const run = await h.start(s.id)
    await h.runner.execute(run.id)

    const done = named(lines, 'run finished')
    expect(done).toHaveLength(1)
    expect(done[0]!.fields).toMatchObject({
      runId: run.id,
      status: 'completed',
      modelCalls: 3,
      toolCalls: 4,
      toolErrors: 2,
      topTools: ['data.read×2', 'data.write×1', 'nope.tool×1'],
      failingTools: ['data.write×1', 'nope.tool×1'],
    })
    expect(typeof done[0]!.fields.durationMs).toBe('number')
    expect((await h.sessions.requireRun(run.id)).data.toolCalls).toEqual({
      'data.read': { calls: 2, errors: 0 },
      'data.write': { calls: 1, errors: 1 },
      'nope.tool': { calls: 1, errors: 1 },
    })
  })

  it('keep counting across a retry after an outage', async () => {
    const { h, lines } = setup([
      callTools([{ name: 'data.read' }]),
      new UnavailableError('model down'),
      callTools([{ name: 'data.read' }]),
      reply('done'),
    ])
    const s = await h.session(['data.read'])
    const run = await h.start(s.id)
    await expect(h.runner.execute(run.id)).rejects.toThrow('model down')
    expect(named(lines, 'run finished')).toHaveLength(0)
    expect((await h.runner.execute(run.id)).status).toBe('completed')
    expect(named(lines, 'run finished')[0]!.fields).toMatchObject({ toolCalls: 2, toolErrors: 0, topTools: ['data.read×2'] })
  })

  it('count calls made from code under their own tool, marked with the call they ran in', async () => {
    const { h, lines } = setup([callTools([{ id: 'call_outer', name: 'outer' }]), reply('done')])
    h.tool({ name: 'outer', effect: 'non_idempotent' }, async (_a, ctx) => {
      await ctx.nested!.call('data.read', {})
      await ctx.nested!.call('data.write', {})
      return { output: 'ran' as Json }
    })
    const s = await h.session(['outer', 'data.read', 'data.write'])
    const run = await h.start(s.id)
    await h.runner.execute(run.id)

    expect(named(lines, 'tool call failed')[0]!.fields).toMatchObject({ tool: 'data.write', nestedIn: 'call_outer' })
    expect(named(lines, 'run finished')[0]!.fields).toMatchObject({
      toolCalls: 3,
      toolErrors: 0,
      nestedCalls: 2,
      nestedErrors: 1,
      failingTools: ['data.write×1'],
    })
  })

  it('count a failed call from code once in toolErrors when it fails its code.run too', async () => {
    const { h, lines } = setup([callTools([{ id: 'call_outer', name: 'outer' }]), reply('done')])
    h.tool({ name: 'outer', effect: 'non_idempotent' }, async (_a, ctx) => {
      const r = await ctx.nested!.call('data.write', {})
      return { output: { error: `raised: ${JSON.stringify(r)}` } as Json, isError: true }
    })
    const s = await h.session(['outer', 'data.write'])
    const run = await h.start(s.id)
    await h.runner.execute(run.id)

    expect(named(lines, 'tool call failed')).toHaveLength(2)
    expect(named(lines, 'run finished')[0]!.fields).toMatchObject({ toolCalls: 2, toolErrors: 1, nestedErrors: 1 })
  })

  it('sum up a failed run too', async () => {
    const { h, lines } = setup([callTools([{ name: 'data.read' }]), new Error('provider said no')])
    const s = await h.session(['data.read'])
    const run = await h.start(s.id)
    expect((await h.runner.execute(run.id)).status).toBe('failed')
    expect(named(lines, 'run finished')).toHaveLength(1)
    expect(named(lines, 'run finished')[0]!.fields).toMatchObject({ status: 'failed', modelCalls: 1, toolCalls: 1 })
  })
})

describe('errorText', () => {
  it('takes the error message or the string, else the whole output, cut short at both ends', () => {
    expect(errorText({ error: 'denied: not yours' })).toBe('denied: not yours')
    expect(errorText({ code: 'timeout' })).toBe('{"code":"timeout"}')
    // An MCP tool's error is often a bare string: logged as it is, not quoted.
    expect(errorText('Tool x failed: column "y" does not exist')).toBe('Tool x failed: column "y" does not exist')
    expect(errorText(null)).toBe('null')
    expect(errorText({ error: 'y'.repeat(500) })).toHaveLength(LOGGED_ERROR_CHARS + 3)
    // A traceback keeps the exception at its end.
    const tb = `Traceback (most recent call last):\n${'  File "x.py", line 1, in <module>\n'.repeat(20)}ImportError: Missing optional dependency 'openpyxl'.`
    expect(errorText({ error: tb })).toMatch(/^Traceback .* … .*ImportError: Missing optional dependency 'openpyxl'\.$/s)
  })
})
