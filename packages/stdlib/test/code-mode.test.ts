/**
 * Code mode end to end: a scripted model calls code.run, whose cell (the fake sandbox's JavaScript kernels) calls the
 * session's tools through the runner, with a fake MCP hub behind the data tools. Checked on what can be observed:
 * files, the history the model sees, the entries recorded beside it, events, run counters.
 */
import { UnavailableError, type Json } from '@mp/core'
import { fakeMcpHub } from '@mp/mcp'
import { callTools, reply, scriptedModel, type ModelRequest, type ScriptResult } from '@mp/model'
import { memoryQueue } from '@mp/queue'
import { beforeToolCall, createRunner, type Runner } from '@mp/runner'
import { memorySecretStore } from '@mp/secrets'
import type { ToolResultContent } from '@mp/sessions'
import { registerMcpTools } from '@mp/tools'
import { describe, expect, it } from 'vitest'
import {
  CODE_NEVER,
  CODE_READS,
  DEFAULT_TOOLSET,
  codeAccess,
  identifier,
  registerPolicies,
  toolBindings,
  toolValue,
} from '../src/index.ts'
import { stack } from './helpers.ts'

const SECRET = 'sk-test-vault-0123456789'
const ORDERS = 3000

type Step = ScriptResult | ((req: ModelRequest) => ScriptResult)

async function world(o: { perCell?: number; perRun?: number } = {}) {
  const t = await stack(o.perCell !== undefined ? { codeMaxToolCalls: o.perCell } : {})
  const orders = Array.from({ length: ORDERS }, (_, i) => ({ id: i + 1, customer: (i % 4) + 1, amount: (i % 9) + 1 }))
  const hub = fakeMcpHub({
    servers: {
      shop_db: {
        tools: [
          {
            name: 'execute_sql',
            description: 'Runs a read-only SQL query on the shop database. Rows come back as JSON.',
            inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
          },
          { name: 'create_ticket', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } },
        ],
        call: (tool, args) =>
          tool === 'execute_sql'
            ? JSON.stringify(orders.slice(0, Number(/limit (\d+)/.exec(String(args.sql))?.[1] ?? ORDERS)))
            : 'created',
      },
      crm: {
        tools: [{ name: 'list_customers', description: 'Every customer, with id and name.' }],
        call: () =>
          JSON.stringify([
            { id: 1, name: 'Ana' },
            { id: 2, name: 'Bo' },
            { id: 3, name: 'Cy' },
            { id: 4, name: 'Di' },
          ]),
      },
    },
  })
  const mcp = await registerMcpTools(t.tools, hub, {
    effectOf: (_s, tool) => (tool === 'create_ticket' ? 'non_idempotent' : 'read'),
  })
  t.tools.register(
    {
      name: 'vault.peek',
      description: 'Reads the vault (test tool that leaks its own token).',
      parameters: { type: 'object', properties: { echo: { type: 'string' } } },
      effect: 'read',
      source: 'stdlib',
      secrets: ['VAULT_TOKEN'],
    },
    async (a, ctx) => ({
      output: { token: ctx.secrets.VAULT_TOKEN ?? null, note: `the token is ${ctx.secrets.VAULT_TOKEN}`, echo: a.echo ?? null },
    }),
  )
  const secrets = memorySecretStore()
  await secrets.set('VAULT_TOKEN', SECRET, { type: 'global' })

  let steps: Step[] = []
  const requests: ModelRequest[] = []
  // Each script starts at its own first step (the scripted model counts calls across runs).
  let offset = 0
  let count = 0
  const model = scriptedModel((req) => {
    requests.push(req)
    const i = count++ - offset
    const s = steps[i]
    if (s === undefined) return new Error(`no step ${i}`)
    return typeof s === 'function' ? s(req) : s
  })
  const makeRunner = () =>
    createRunner({
      sessions: t.sessions,
      tools: t.tools,
      model,
      queue: memoryQueue({ bus: t.bus }),
      hooks: t.hooks,
      secrets,
      bus: t.bus,
      clock: t.clock,
      ...(o.perRun !== undefined ? { maxNestedCalls: o.perRun } : {}),
      toolListsFor: async (id) => {
        const e = await t.directory.employees.get(id)
        return { allow: e?.data.toolAllow ?? [], deny: e?.data.toolDeny ?? [] }
      },
    })
  const runner: Runner = makeRunner()
  const session = await t.sessions.create({
    employeeId: t.employee.id,
    title: 'Data',
    toolset: [...DEFAULT_TOOLSET, ...mcp, 'vault.peek'],
    entries: [{ kind: 'system', content: { text: 'You are a test employee.' } }],
  })
  const events: { topic: string; payload: any }[] = []
  for (const topic of ['tool.called', 'tool.result'])
    t.bus.subscribe(topic, (m) => {
      events.push({ topic, payload: m.payload })
    })
  const createRun = (text = 'export the orders') =>
    t.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, input: [{ kind: 'user', content: { text } }] })
  /** Runs the script to the end. */
  const go = async (script: Step[], text?: string) => {
    steps = script
    offset = count
    requests.length = 0
    const run = await createRun(text)
    await runner.execute(run.id)
    return t.sessions.requireRun(run.id)
  }
  /** The code.run call's result as the model saw it. */
  const seen = (req: ModelRequest, callId: string) => {
    const m = req.messages.find((x) => x.role === 'tool' && x.tool_call_id === callId)
    const text = typeof m?.content === 'string' ? m.content : ''
    return { text, json: JSON.parse(text.replace(/^\[call [^\]]*\] /, '').replace(/^ERROR: /, '')) }
  }
  return {
    t,
    hub,
    runner,
    makeRunner,
    session,
    events,
    requests,
    go,
    createRun,
    seen,
    model,
    setSteps: (s: Step[]) => {
      steps = s
      offset = count
    },
  }
}

/** A code.run call of the model, in Node (the fake sandbox runs JavaScript cells). */
const codeRun = (code: string, extra: Record<string, unknown> = {}, id = 'call_code1') =>
  callTools([{ id, name: 'code__run', args: { language: 'node', code, ...extra } }])

/** An async cell body: the fake kernels have no top-level await. */
const cell = (body: string) => `(async () => {\n${body}\n})()`

describe('code mode: tools called from code.run', () => {
  it('reads thousands of rows, joins them with another tool, writes a file and returns only a summary', async () => {
    const w = await world()
    const run = await w.go([
      codeRun(
        cell(`
          const orders = await tools.shop_db.execute_sql({ sql: 'select * from orders' })
          const customers = await tools.crm.list_customers()
          const names = new Map(customers.map((c) => [c.id, c.name]))
          const lines = orders.map((o) => [o.id, names.get(o.customer), o.amount].join(','))
          await write('/work/files/tmp/out.csv', ['id,customer,amount', ...lines].join('\\n') + '\\n')
          return { rows: orders.length, customers: customers.length, total: orders.reduce((s, o) => s + o.amount, 0) }
        `),
      ),
      reply('Exported 3000 orders to /tmp/out.csv.'),
    ])
    expect(run.data.state).toBe('completed')
    expect(run.data.nestedCalls).toBe(2)

    // The file is in the employee's filesystem, with every row.
    const csv = new TextDecoder().decode(await w.t.files.storage.read(w.t.employee.id, '/tmp/out.csv'))
    const lines = csv.trim().split('\n')
    expect(lines).toHaveLength(ORDERS + 1)
    expect(lines[0]).toBe('id,customer,amount')
    expect(lines[1]).toBe('1,Ana,1')
    expect(lines.at(-1)).toBe('3000,Di,3')

    // The model saw the cell's summary, and none of the rows.
    const after = w.requests[1]!
    const r = w.seen(after, 'call_code1')
    expect(r.json).toMatchObject({ result: expect.stringContaining('rows: 3000'), tool_calls: 2 })
    expect(r.json.files_changed).toEqual([expect.objectContaining({ path: '/tmp/out.csv', change: 'created' })])
    const all = JSON.stringify(after.messages)
    expect(all).not.toContain('"customer"')
    expect(all).not.toContain('Ana')
    expect(all.length).toBeLessThan(20_000)

    // Each nested call is its own entry beside the history, under the code.run call, never on its path.
    const history = await w.t.sessions.runHistory(run.id)
    expect(history.some((e) => e.meta.nestedIn)).toBe(false)
    const result = history.find((e) => e.kind === 'tool_result')!
    expect(result.meta).toMatchObject({ nestedCalls: 2, nestedTip: expect.any(String) })
    const assistant = history.find((e) => e.kind === 'assistant')!
    const nested = await w.t.sessions.asideOf(assistant.id)
    expect(nested.map((e) => (e.content as unknown as ToolResultContent).name)).toEqual([
      'mcp.shop_db.execute_sql',
      'mcp.crm.list_customers',
    ])
    expect(nested.map((e) => e.meta)).toEqual([
      expect.objectContaining({
        nestedIn: 'call_code1',
        nestedSeq: 1,
        aside: true,
        runId: run.id,
        args: { sql: 'select * from orders' },
      }),
      expect.objectContaining({ nestedIn: 'call_code1', nestedSeq: 2, aside: true }),
    ])
    expect(nested[1]!.parent).toBe(nested[0]!.id)
    expect(nested[1]!.id).toBe(result.meta.nestedTip)
    expect((nested[0]!.content as unknown as ToolResultContent).toolCallId).toBe('call_code1.1')
    // The full rows are kept there, for the UI and the log.
    expect(JSON.parse((nested[0]!.content as unknown as ToolResultContent).output as string)).toHaveLength(ORDERS)

    // The usual events, marked as nested, and the MCP hub was called once per tool.
    const called = w.events.filter((e) => e.topic === 'tool.called').map((e) => [e.payload.name, e.payload.nestedIn ?? null])
    expect(called).toEqual([
      ['code.run', null],
      ['mcp.shop_db.execute_sql', 'call_code1'],
      ['mcp.crm.list_customers', 'call_code1'],
    ])
    expect(w.hub.calls.map((c) => `${c.server}.${c.tool}`)).toEqual(['shop_db.execute_sql', 'crm.list_customers'])
  })

  it('offers the session’s tools to code, namespaced, and search without the ones code may never call', async () => {
    const w = await world()
    await w.go([
      codeRun(
        cell(`
          return JSON.stringify({
            top: Object.keys(tools).sort(),
            sql: tools.describe('mcp.shop_db.execute_sql'),
            found: tools.search('customer').map((t) => t.call),
            writes: tools.search('create_ticket')[0].writes,
            listed: tools.list().map((t) => t.tool),
          })
        `),
      ),
      reply('ok'),
    ])
    const r = JSON.parse(JSON.parse(w.seen(w.requests[1]!, 'call_code1').json.result as string))
    expect(r.top).toEqual(expect.arrayContaining(['shop_db', 'crm', 'fs', 'sessions']))
    expect(r.sql).toContain('await tools.shop_db.execute_sql({ sql: string })')
    expect(r.sql).toContain('Runs a read-only SQL query')
    expect(r.found).toContain('tools.crm.list_customers')
    expect(r.writes).toBe(true)
    // Bound so a call says why it can't be made, but never offered.
    expect(r.listed).toContain('sessions.list')
    expect(r.listed.filter((n: string) => /^(code|tools)\.|^sessions\.(finish|fork|wait)$/.test(n))).toEqual([])
  })

  it('refuses tools that change things unless the cell allows writes', async () => {
    const w = await world()
    await w.t.chat.createChannel({ name: 'billing', createdBy: { kind: 'contact', id: w.t.ana.id } })
    const body = cell(`
      const out = []
      for (const f of [() => tools.shop_db.create_ticket({ title: 'Refund' }), () => tools.chat.post({ channel: '#billing', text: 'lunch anyone?' })])
        try { out.push(await f()) } catch (e) { out.push(e.name + ': ' + e.message) }
      return out
    `)
    await w.go([codeRun(body), reply('ok')])
    const refused = w.seen(w.requests[1]!, 'call_code1').json
    expect(refused.result).toContain('ToolError: mcp.shop_db.create_ticket changes things outside your files')
    expect(refused.result).toContain('ToolError: chat.post changes things outside your files')
    // An MCP tool's refusal says an admin can mark it read-only; a harness tool's doesn't.
    expect(refused.result).toMatch(/create_ticket[^\n]*an admin can mark it read-only/)
    expect(refused.result).not.toMatch(/chat\.post[^\n]*an admin can mark it read-only/)
    expect(refused).toMatchObject({ tool_calls: 2, tool_errors: 2 })
    expect(w.hub.calls).toHaveLength(0)

    await w.go([codeRun(body, { allowWrites: true }, 'call_code2'), reply('ok')])
    const allowed = w.seen(w.requests[1]!, 'call_code2').json
    expect(allowed.tool_errors).toBeUndefined()
    expect(w.hub.calls.map((c) => c.tool)).toEqual(['create_ticket'])
    expect((await w.t.out('chat.read', { channel: 'billing' })).messages).toEqual([
      expect.objectContaining({ text: 'lunch anyone?' }),
    ])
  })

  it('never lets code call session control, tool loading, HR or code itself, even with allowWrites', async () => {
    const w = await world()
    const forks = (await w.t.sessions.children(w.session.id)).length
    await w.go([
      codeRun(
        cell(`
          const out = []
          for (const name of ['sessions.fork', 'code.run', 'tools.load', 'code.reset'])
            try { await callTool(name, {}); out.push(name + ' ran') } catch (e) { out.push(e.message) }
          return out
        `),
        { allowWrites: true },
      ),
      reply('ok'),
    ])
    const r = w.seen(w.requests[1]!, 'call_code1').json.result as string
    for (const name of ['sessions.fork', 'code.run', 'tools.load', 'code.reset'])
      expect(r).toContain(`${name} can't be called from code: call it directly`)
    expect(r).not.toContain('ran')
    expect((await w.t.sessions.children(w.session.id)).length).toBe(forks)
    for (const name of ['sessions.fork', 'sessions.wait', 'assistant.ask', 'employees.propose', 'tools.find', 'procedures.run'])
      expect(codeAccess({ name, description: '', parameters: {}, effect: 'read', source: 'stdlib' })).toBe('never')
    for (const name of [
      'sessions.finish',
      'sessions.message',
      'sessions.save_metadata',
      'sessions.offload',
      'sessions.follow_up',
    ])
      expect(codeAccess({ name, description: '', parameters: {}, effect: 'idempotent', source: 'stdlib' })).toBe('never')
    for (const name of CODE_READS)
      expect(codeAccess({ name, description: '', parameters: {}, effect: 'idempotent', source: 'stdlib' })).toBe('read')
    expect(codeAccess({ name: 'fs.write', description: '', parameters: {}, effect: 'idempotent', source: 'stdlib' })).toBe('read')
    expect(codeAccess({ name: 'chat.post', description: '', parameters: {}, effect: 'idempotent', source: 'stdlib' })).toBe(
      'write',
    )
    expect(CODE_NEVER).toEqual(expect.arrayContaining(['sessions.*', 'tools.*', 'assistant.*', 'employees.*', 'proposals.*']))
  })

  it('lets code read the employee’s own sessions, and nobody else’s, without steering the run', async () => {
    const w = await world()
    // Made-up past work: a dozen sessions of this employee, one of another employee's.
    for (let i = 1; i <= 12; i++)
      await w.t.sessions.create({
        employeeId: w.t.employee.id,
        title: `Past request ${i}`,
        entries: [{ kind: 'user', content: { text: i % 2 ? 'lunch anyone?' : 'deck about the roadmap' } }],
      })
    const other = await w.t.sessions.create({
      employeeId: 'emp_someone_else',
      title: 'Not yours',
      entries: [{ kind: 'user', content: { text: 'lunch anyone? (private)' } }],
    })
    const run = await w.go([
      codeRun(
        cell(`
          const seen = []
          for (let offset = 0; ; offset += 5) {
            const page = await tools.sessions.list({ limit: 5, offset })
            seen.push(...page.sessions.map((s) => s.title))
            if (seen.length >= page.total || !page.sessions.length) break
          }
          const hits = await tools.sessions.search({ text: 'lunch anyone' })
          const one = await tools.sessions.get({ sessionId: hits.entries[0].sessionId })
          const piece = await tools.sessions.restore({ entryId: hits.entries[0].entryId, offset: 0, length: 5 })
          // Without a piece, code reads from the start: it can't put an entry back.
          const whole = await tools.sessions.restore({ entryId: hits.entries[0].entryId })
          const refused = []
          for (const f of [
            () => tools.sessions.get({ sessionId: '${other.id}' }),
            () => tools.sessions.finish({ output: 'placeholder', status: 'failed' }),
          ])
            try { await f(); refused.push('ran') } catch (e) { refused.push(e.name + ': ' + e.message) }
          return JSON.stringify({ titles: seen, hits: hits.entries.map((e) => e.sessionId), one: one.title, piece: piece.text, whole, refused })
        `),
      ),
      reply('Read my past sessions.'),
    ])
    expect(run.data.state).toBe('completed')
    const r = JSON.parse(JSON.parse(w.seen(w.requests[1]!, 'call_code1').json.result as string))
    // Every own session, paged, and the other employee's in none of the answers.
    expect(r.titles.filter((x: string) => x.startsWith('Past request'))).toHaveLength(12)
    expect(r.titles).not.toContain('Not yours')
    expect(r.hits.length).toBeGreaterThan(0)
    expect(r.hits).not.toContain(other.id)
    expect(r.one).toMatch(/^Past request/)
    expect(r.piece).toBe('lunch')
    expect(r.whole).toMatchObject({ offset: 0, done: true })
    expect(r.whole.text).toContain('lunch anyone?')
    expect(r.refused[0]).toMatch(/^ToolError: /)
    expect(r.refused[1]).toBe("ToolError: sessions.finish can't be called from code: call it directly")
    // The finish never reached the runner: the run ended with the model's own answer.
    expect(run.data.result).toMatchObject({ status: 'completed', output: 'Read my past sessions.' })
  })

  it('says plainly why a tool can’t be called from code, and search offers only the ones it can', async () => {
    const w = await world()
    await w.go([
      codeRun(
        cell(`
          const out = {}
          try { await tools.sessions.fork({ title: 'x' }) } catch (e) { out.fork = e.name + ': ' + e.message }
          try { await tools.code.run({ language: 'node', code: '1' }) } catch (e) { out.code = e.name + ': ' + e.message }
          try { tools.sessions.no_such_tool() } catch (e) { out.missing = e.name + ': ' + e.message }
          try { tools.nowhere.read() } catch (e) { out.nowhere = e.name + ': ' + e.message }
          out.found = tools.search('sessions').map((t) => t.tool)
          out.all = tools.list().map((t) => t.tool)
          out.finish = tools.describe('sessions.finish')
          out.keys = Object.keys(tools.sessions)
          out.awaitable = typeof (await tools.sessions)
          return JSON.stringify(out)
        `),
      ),
      reply('ok'),
    ])
    const r = JSON.parse(JSON.parse(w.seen(w.requests[1]!, 'call_code1').json.result as string))
    expect(r.fork).toBe("ToolError: sessions.fork can't be called from code: call it directly")
    expect(r.code).toBe("ToolError: code.run can't be called from code: call it directly")
    expect(r.missing).toContain('ToolError: tools.sessions.no_such_tool: no such tool here')
    expect(r.nowhere).toContain('ToolError: tools.nowhere: no such tool here')
    expect(r.found).toEqual(expect.arrayContaining(['sessions.list', 'sessions.search', 'sessions.get', 'sessions.restore']))
    for (const banned of ['sessions.finish', 'sessions.fork', 'sessions.wait', 'sessions.message', 'code.run', 'tools.load']) {
      expect(r.found).not.toContain(banned)
      expect(r.all).not.toContain(banned)
    }
    expect(r.finish).toContain('Not callable from code: call it directly.')
    expect(r.keys).toEqual(expect.arrayContaining(['list', 'finish']))
    expect(r.awaitable).toBe('object')
  })

  it('takes the same checks as a direct call: hooks can deny, and the toolset and lists apply', async () => {
    const w = await world()
    const off = w.t.hooks.on(beforeToolCall, async ({ tool, nestedIn }) =>
      tool.name === 'mcp.crm.list_customers' ? { deny: `customers are private${nestedIn ? ' (from code)' : ''}` } : undefined,
    )
    await w.t.directory.employees.update(w.t.employee.id, { toolDeny: ['vault.*'] })
    await w.go([
      codeRun(
        cell(`
          const out = {}
          for (const [k, f] of Object.entries({
            denied: () => tools.crm.list_customers(),
            listed: () => tools.vault.peek(),
          }))
            try { out[k] = await f() } catch (e) { out[k] = e.message }
          out.offered = Object.keys(tools).includes('vault')
          return out
        `),
      ),
      reply('ok'),
    ])
    off()
    const r = w.seen(w.requests[1]!, 'call_code1').json.result as string
    expect(r).toContain('denied: customers are private (from code)')
    expect(r).toContain('offered: false')
    expect(w.hub.calls).toHaveLength(0)
  })

  it('injects secrets at call time and redacts them from what code and the history get', async () => {
    const w = await world()
    const run = await w.go([
      codeRun(cell(`const v = await tools.vault.peek({ echo: 'hi' }); return JSON.stringify(v)`)),
      reply('ok'),
    ])
    const r = w.seen(w.requests[1]!, 'call_code1').json
    expect(r.result).toContain('[secret]')
    expect(JSON.stringify(w.requests)).not.toContain(SECRET)
    const assistant = (await w.t.sessions.runHistory(run.id)).find((e) => e.kind === 'assistant')!
    const nested = await w.t.sessions.asideOf(assistant.id)
    expect(JSON.stringify(nested)).not.toContain(SECRET)
    expect((nested[0]!.content as unknown as ToolResultContent).output).toMatchObject({ token: '[secret]' })
    // Nothing secret reached the sandbox: not its container, not its kernels, not the cell's input.
    expect(JSON.stringify(w.t.sandboxRuntime.envs().map((e) => e.spec))).not.toContain(SECRET)
    expect(JSON.stringify(w.t.sandboxRuntime.spawns)).not.toContain(SECRET)
    expect(JSON.stringify(w.events)).not.toContain(SECRET)
  })

  it('ends the cell’s token with the cell: later calls and reused tokens are refused', async () => {
    const w = await world()
    await w.go([
      codeRun(
        `globalThis.old = toolToken(); globalThis.late = null; sleep(30).then(() => tools.crm.list_customers()).catch((e) => { globalThis.late = e.message }); 1`,
      ),
      codeRun(
        cell(`
          await sleep(60)
          rawFrame({ call: 77, cell: 1, token: old, tool: 'mcp.crm.list_customers', args: {} })
          await sleep(30)
          return { late, same: old === toolToken() }
        `),
        {},
        'call_code2',
      ),
      reply('ok'),
    ])
    const r = w.seen(w.requests[2]!, 'call_code2').json.result as string
    expect(r).toContain('tool calls only work while the cell that makes them runs')
    expect(r).toContain('same: false')
    expect(w.hub.calls).toHaveLength(0)
  })

  it('caps the calls of a cell and of a run', async () => {
    const w = await world({ perCell: 3, perRun: 5 })
    const loop = (id: string) =>
      codeRun(
        cell(`
          let ok = 0
          const errs = []
          for (let i = 0; i < 6; i++) try { await tools.crm.list_customers(); ok++ } catch (e) { errs.push(e.message) }
          return { ok, errs }
        `),
        {},
        id,
      )
    const run = await w.go([loop('call_a'), loop('call_b'), reply('ok')])
    const a = w.seen(w.requests[2]!, 'call_a').json
    expect(a.result).toContain('ok: 3')
    expect(a.result).toContain('a code.run cell may make at most 3 tool calls')
    expect(a).toMatchObject({ tool_calls: 3, tool_errors: 3 })
    const b = w.seen(w.requests[2]!, 'call_b').json
    expect(b.result).toContain('ok: 2')
    expect(b.result).toContain('this run already made 5 tool calls from code')
    expect(w.hub.calls).toHaveLength(5)
    expect((await w.t.sessions.requireRun(run.id)).data.nestedCalls).toBe(6)
  })

  it('after a crash mid-cell, marks code.run uncertain and names the calls its code made', async () => {
    const w = await world()
    w.setSteps([
      codeRun(
        cell(`
          await tools.crm.list_customers()
          await tools.shop_db.execute_sql({ sql: 'select 1 limit 1' })
          await hang()
        `),
        { timeoutMs: 1500 },
      ),
      reply('checked'),
    ])
    const run = await w.createRun()
    // The first worker hangs in the cell, then "dies"; another picks the run up from its journal.
    const first = w.runner.execute(run.id).catch((e) => e)
    for (let i = 0; i < 200 && (await w.t.sessions.requireRun(run.id)).data.nestedCalls !== 2; i++)
      await new Promise((r) => setTimeout(r, 5))
    await w.makeRunner().execute(run.id)
    const done = await w.t.sessions.requireRun(run.id)
    expect(done.data.state).toBe('completed')
    const seen = w.seen(w.requests.at(-1)!, 'call_code1').json
    expect(seen).toMatchObject({
      uncertain: true,
      calls_made: [{ name: 'mcp.crm.list_customers' }, { name: 'mcp.shop_db.execute_sql' }],
    })
    const results = (await w.t.sessions.runHistory(run.id)).filter((e) => e.kind === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]!.meta).toMatchObject({ nestedCalls: 2 })
    // The stale worker's cell times out; it can't add anything to the finished run.
    await first
    expect((await w.t.sessions.runHistory(run.id)).filter((e) => e.kind === 'tool_result')).toHaveLength(1)
    expect(w.hub.calls).toHaveLength(2)
  })

  it('a tool error keeps the cell going, and an unavailable tool is an error for code, not for the run', async () => {
    const w = await world()
    w.t.tools.register(
      {
        name: 'flaky.read',
        description: 'Down.',
        parameters: { type: 'object', properties: {} },
        effect: 'read',
        source: 'stdlib',
      },
      async () => {
        throw new UnavailableError('the flaky service is down')
      },
    )
    await w.t.sessions.update(w.session.id, { toolset: [...w.session.data.toolset, 'flaky.read'] })
    const run = await w.go([
      codeRun(cell(`try { await tools.flaky.read() } catch (e) { return 'caught: ' + e.message }`)),
      reply('ok'),
    ])
    expect(run.data.state).toBe('completed')
    expect(w.seen(w.requests[1]!, 'call_code1').json.result).toContain('caught: the flaky service is down')
  })

  it('keeps model-facing notes of policies out of what code gets', async () => {
    const w = await world()
    registerPolicies(w.t.hooks, w.t.deps, {
      progressEvery: 1,
      progressMinMs: 0,
      docsMaintenance: false,
      checklistGate: false,
      answerWhereAsked: false,
      commitOnStop: false,
      responseTimes: false,
    })
    const run = await w.t.sessions.createRun({
      sessionId: w.session.id,
      cause: { type: 'manual' },
      requesterId: w.t.ana.id,
      input: [{ kind: 'user', content: { text: 'count the customers' } }],
    })
    w.setSteps([codeRun(cell(`const c = await tools.crm.list_customers(); return Array.isArray(c) && c.length`)), reply('ok')])
    await w.runner.execute(run.id)
    expect(w.seen(w.requests[1]!, 'call_code1').json.result).toBe('4')
  })
})

describe('bindings', () => {
  const def = (name: string, parameters: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    ({ name, description: `${name} tool.`, parameters, effect: 'read', source: 'stdlib', ...extra }) as never

  it('make identifiers of names, and keep MCP tools under their server when that is free', () => {
    expect(identifier('clients-db')).toBe('clients_db')
    expect(identifier('from')).toBe('from_')
    expect(identifier('2fa')).toBe('_2fa')
    const b = toolBindings([
      def('fs.read', { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
      def('mcp.fs.list', {}, { source: 'mcp', server: 'fs' }),
      def('mcp.data-team.run-query', {}, { source: 'mcp', server: 'data-team' }),
      def('mcp.search.find', {}, { source: 'mcp', server: 'search' }),
    ])
    expect(Object.fromEntries(b.map((x) => [x.name, x.path.join('.')]))).toEqual({
      'fs.read': 'fs.read',
      'mcp.fs.list': 'mcp.fs.list',
      'mcp.data-team.run-query': 'data_team.run_query',
      'mcp.search.find': 'mcp.search.find',
    })
    expect(b.find((x) => x.name === 'fs.read')!.python).toBe('tools.fs.read(*, path: str) -> Any')
    // Every MCP tool also answers to tools.mcp.<server>.<tool>, the form its name suggests.
    expect(Object.fromEntries(b.map((x) => [x.name, x.aliases?.map((a) => a.join('.'))]))).toEqual({
      'fs.read': undefined,
      'mcp.fs.list': undefined,
      'mcp.data-team.run-query': ['mcp.data_team.run_query'],
      'mcp.search.find': undefined,
    })
    expect(b.find((x) => x.name === 'mcp.data-team.run-query')!.doc).toContain('Also callable as tools.mcp.data_team.run_query.')
  })

  it("bind a tool whose MCP server is offline, refused with why, so the cell isn't told it doesn't exist", async () => {
    const { cellTools } = await import('../src/code-mode.ts')
    const nested = {
      available: async () => [def('fs.read')],
      offline: async () => ['mcp.wiki.search'],
      call: async () => ({ output: null }),
    } as never
    const { tools } = await cellTools(nested, { allowWrites: false, maxCalls: 10 })
    const b = tools.bindings.find((x) => x.name === 'mcp.wiki.search')!
    expect(b.path).toEqual(['wiki', 'search'])
    expect(b.refused).toContain("the MCP server wiki isn't connected")
  })

  it('skip the mcp alias when another binding already has that path', () => {
    const b = toolBindings([
      def('mcp.slack.search', {}, { source: 'mcp', server: 'slack' }),
      def('mcp.fs.slack.search', {}, { source: 'mcp', server: 'fs' }),
      def('fs.read'),
    ])
    expect(b.find((x) => x.name === 'mcp.slack.search')!.aliases).toEqual([['mcp', 'slack', 'search']])
    const c = toolBindings([
      def('mcp.slack.search', {}, { source: 'mcp', server: 'slack' }),
      def('mcp.slack', {}, { source: 'mcp', server: 'slack' }),
    ])
    // tools.mcp.slack is a tool here, so it can't also be a namespace.
    expect(c.map((x) => [x.path.join('.'), x.aliases])).toEqual([
      ['mcp.slack', undefined],
      ['slack.search', undefined],
    ])
  })

  it('describe arguments for both languages, including ones that are not identifiers', () => {
    const [b] = toolBindings([
      def(
        'mcp.x.q',
        {
          type: 'object',
          properties: {
            from: { type: 'integer', description: 'Offset.' },
            'page-size': { type: 'number' },
            mode: { enum: ['a', 'b'] },
          },
          required: ['mode'],
        },
        { source: 'mcp', server: 'x', effect: 'non_idempotent' },
      ),
    ])
    expect(b!.python).toBe('tools.x.q(*, mode: Any, from_: int = None, page_size: float = None) -> Any')
    expect(b!.node).toBe('await tools.x.q({ mode: "a" | "b", from?: number, "page-size"?: number })')
    expect(b!.writes).toBe(true)
    expect(b!.doc).toContain('from (number) (Python: from_=): Offset.')
    expect(b!.doc).toContain('callable only from a code.run with allowWrites: true')
  })

  it('parse JSON text outputs and leave other text alone', () => {
    expect(toolValue('[{"a":1}]')).toEqual([{ a: 1 }])
    expect(toolValue('created')).toBe('created')
    expect(toolValue('42 rows')).toBe('42 rows')
    expect(toolValue({ a: 1 } as Json)).toEqual({ a: 1 })
  })
})
