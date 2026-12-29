import { DeniedError, NotFoundError, systemClock, memoryLogger } from '@mp/core'
import { memorySecretStore } from '@mp/secrets'
import { createToolRegistry, type EffectClass, type ToolHandler } from '@mp/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createToolReader } from '../src/live-tools.ts'
import { type TestApp, testApp } from './helpers.ts'

const def = (name: string, effect: EffectClass = 'read', more: object = {}) => ({
  name,
  description: '',
  parameters: { type: 'object', properties: {} },
  effect,
  source: 'mcp' as const,
  ...more,
})

describe('calling a read tool outside a run', () => {
  const tools = createToolRegistry()
  const secrets = memorySecretStore()
  const effects = new Map<string, EffectClass>()
  const read = createToolReader({
    tools,
    secrets,
    toolListsFor: async (id) => ({ allow: id === 'emp_ana' ? ['**'] : ['mcp.other.*'], deny: ['mcp.billing.hidden'] }),
    effectFor: (name, id) => effects.get(`${id}:${name}`),
    redact: (x) => x,
    clock: systemClock,
    logger: memoryLogger([]),
  })
  const call = (name: string, id = 'emp_ana', timeoutMs = 1000) => read(id, name, { a: 1 }, { timeoutMs })
  let called = 0
  const handler: ToolHandler = async (args) => {
    called++
    return { output: { args } }
  }

  beforeAll(() => {
    for (const d of [
      def('mcp.billing.list'),
      def('mcp.billing.hidden'),
      def('mcp.billing.refund', 'non_idempotent'),
      def('mcp.billing.touch', 'idempotent'),
      def('mcp.slack.read_channel'),
      def('chat.read', 'read', { source: 'stdlib' }),
    ])
      tools.register(d, handler)
  })

  it('calls what only reads, for an employee who has it', async () => {
    expect(await call('mcp.billing.list')).toEqual({ args: { a: 1 } })
  })

  it('refuses everything else before calling it', async () => {
    called = 0
    for (const name of ['mcp.billing.refund', 'mcp.billing.touch', 'mcp.slack.read_channel', 'chat.read', 'mcp.billing.hidden'])
      await expect(call(name), name).rejects.toBeInstanceOf(DeniedError)
    await expect(call('mcp.billing.list', 'emp_bo')).rejects.toBeInstanceOf(DeniedError)
    await expect(call('mcp.billing.gone')).rejects.toBeInstanceOf(NotFoundError)
    expect(called).toBe(0)
  })

  it('goes by the effect on the employee’s own server, as it is now', async () => {
    effects.set('emp_ana:mcp.billing.list', 'non_idempotent')
    await expect(call('mcp.billing.list')).rejects.toThrow(/mark it Read/)
    effects.set('emp_ana:mcp.billing.list', 'read')
    await expect(call('mcp.billing.list')).resolves.toBeTruthy()
  })

  it('gives errors as errors, without secrets, and doesn’t wait for a tool that hangs', async () => {
    await secrets.set('BILLING_KEY', 'example-billing-key', { type: 'global' })
    tools.register(def('mcp.billing.bad', 'read', { secrets: ['BILLING_KEY'] }), async (_a, ctx) => ({
      output: `refused ${ctx.secrets.BILLING_KEY}`,
      isError: true,
    }))
    tools.register(def('mcp.billing.hang'), () => new Promise(() => {}))
    const err = await call('mcp.billing.bad').catch((e) => e)
    expect(err.message).toMatch(/^refused/)
    expect(err.message).not.toContain('example-billing-key')
    await expect(call('mcp.billing.hang', 'emp_ana', 50)).rejects.toThrow(/longer than/)
  })
})

describe('a live page over a tool', () => {
  let t: TestApp
  beforeAll(async () => {
    t = await testApp()
  })
  afterAll(() => t.close())

  it('shows its rows, shares one call, and stops when the tool is no longer marked as reading', async () => {
    const s = t.a.services
    const employee = await s.directory.employees.create({ name: 'Ana', personality: 'x', toolAllow: ['**'] })
    let calls = 0
    const register = (effect: EffectClass) =>
      s.tools.register(
        def('mcp.billing.list_subscriptions', effect),
        async (args) => ({ output: JSON.stringify({ list: [{ plan: { id: args.plan ?? 'all' }, n: ++calls }] }) }),
        { replace: true },
      )
    register('read')
    const actor = { type: 'system', id: 'test' } as const
    await s.databases.queries.save(
      employee.id,
      {
        name: 'subs',
        description: 'Subscriptions',
        tool: 'mcp.billing.list_subscriptions',
        query: { plan: '{{plan}}', secret_filter: 'internal-only' },
        params: [{ name: 'plan', type: 'string', optional: true }],
      },
      actor,
    )
    const { artifact } = await s.artifacts.publish({
      employeeId: employee.id,
      title: 'Subscriptions',
      type: 'data',
      content: {
        filters: [{ name: 'plan', type: 'text' }],
        panels: [{ title: 'Subscriptions', type: 'table', query: 'subs', columns: ['plan.id', 'n'] }],
      },
    })
    const { headers } = await t.admin()
    const run = (args: object = {}) =>
      t.req('POST', `/api/artifacts/${artifact.id}/rpc`, { op: 'query.run', args: { name: 'p1', args } }, headers)
    const before = calls
    const first = await run({ plan: 'pro' })
    expect(first.body.result).toMatchObject({ columns: ['plan.id', 'n'], rows: [['pro', before + 1]] })
    await Promise.all([run({ plan: 'pro' }), run({ plan: 'pro' })])
    expect(calls).toBe(before + 1)

    const detail = JSON.stringify((await t.req('GET', `/api/artifacts/${artifact.id}`, undefined, headers)).body)
    for (const hidden of ['list_subscriptions', 'internal-only']) expect(detail).not.toContain(hidden)
    expect(artifact.data.capabilities!.query!.p1!.refresh).toBe(300)

    register('non_idempotent')
    expect((await run({ plan: 'free' })).body.error.message).toMatch(/marked as a tool that only reads/)
    expect(calls).toBe(before + 1)
  })
})
