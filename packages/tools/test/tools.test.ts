import {
  ConflictError,
  DeniedError,
  LimitError,
  type LogLine,
  ManualClock,
  memoryLogger,
  NotFoundError,
  UnavailableError,
  ValidationError,
  silentLogger,
} from '@mp/core'
import type { McpCallResult, McpHub, McpToolInfo } from '@mp/mcp'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  checkArgs,
  createToolRegistry,
  mcpToolName,
  registerMcpTools,
  renameArgs,
  toProviderName,
  type ToolContext,
  type ToolDefinition,
  type ToolRegistry,
} from '../src/index.ts'

const def = (name: string, over: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `does ${name}`,
  parameters: { type: 'object', properties: {} },
  effect: 'read',
  source: 'stdlib',
  ...over,
})

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  employeeId: 'emp_1',
  sessionId: 'ses_1',
  runId: 'run_1',
  callId: 'call_1',
  idempotencyKey: 'run_1:1:call_1',
  secrets: {},
  signal: new AbortController().signal,
  logger: silentLogger,
  clock: new ManualClock(),
  emit: () => {},
  ...over,
})

const ok = async () => ({ output: 'ok' })

let reg: ToolRegistry
beforeEach(() => {
  reg = createToolRegistry()
})

describe('register', () => {
  it('registers, gets, lists sorted and unregisters', () => {
    reg.register(def('sessions.fork'), ok)
    reg.register(def('chat.post', { effect: 'idempotent' }), ok)
    expect(reg.list().map((d) => d.name)).toEqual(['chat.post', 'sessions.fork'])
    expect(reg.get('chat.post')!.def.effect).toBe('idempotent')
    expect(reg.get('nope')).toBeNull()
    expect(reg.unregister('chat.post')).toBe(true)
    expect(reg.unregister('chat.post')).toBe(false)
    expect(reg.list().map((d) => d.name)).toEqual(['sessions.fork'])
  })

  it('refuses duplicates unless replace', () => {
    reg.register(def('a.b'), ok)
    expect(() => reg.register(def('a.b'), ok)).toThrow(ConflictError)
    reg.register(def('a.b', { description: 'new' }), ok, { replace: true })
    expect(reg.get('a.b')!.def.description).toBe('new')
  })

  it('refuses provider-name clashes', () => {
    reg.register(def('a.b'), ok)
    expect(() => reg.register(def('a__b'), ok)).toThrow(ConflictError)
  })

  it('validates definitions', () => {
    expect(() => reg.register(def('bad name'), ok)).toThrow(ValidationError)
    expect(() => reg.register(def('a..b'), ok)).toThrow(ValidationError)
    expect(() => reg.register(def('a.b', { effect: 'write' as any }), ok)).toThrow(ValidationError)
    expect(() => reg.register(def('a.b', { source: 'x' as any }), ok)).toThrow(ValidationError)
    expect(() => reg.register(def('a.b', { parameters: null as any }), ok)).toThrow(ValidationError)
    expect(() => reg.register(def('a.b'), null as any)).toThrow(ValidationError)
  })
})

describe('allow and deny lists', () => {
  beforeEach(() => {
    for (const n of [
      'sessions.fork',
      'sessions.loop',
      'chat.post',
      'mcp.linear.create_issue',
      'mcp.linear.list',
      'mcp.slack.post',
    ])
      reg.register(def(n), ok)
  })

  it('allows nothing by default', () => {
    expect(reg.allowed({ allow: [], deny: [] })).toEqual([])
    expect(reg.isAllowed('chat.post', { allow: [], deny: [] })).toBe(false)
  })

  it('matches patterns and lets deny win', () => {
    const lists = { allow: ['sessions.*', 'mcp.**', 'chat.post'], deny: ['mcp.slack.*', 'sessions.loop'] }
    expect(reg.allowed(lists).map((d) => d.name)).toEqual([
      'chat.post',
      'mcp.linear.create_issue',
      'mcp.linear.list',
      'sessions.fork',
    ])
    expect(reg.isAllowed('mcp.slack.post', lists)).toBe(false)
    expect(reg.isAllowed('sessions.fork', lists)).toBe(true)
    expect(reg.isAllowed('unknown.tool', { allow: ['**'], deny: [] })).toBe(false)
    expect(reg.allowed({ allow: ['mcp.*'], deny: [] })).toEqual([])
  })

  it('turns an opt-in tool on only for a pattern that names its namespace', () => {
    reg.register(def('employees.propose', { optIn: true }), ok)
    reg.register(def('employees.list', { optIn: true }), ok)
    const on = (allow: string[], deny: string[] = []) => reg.isAllowed('employees.propose', { allow, deny })
    expect(on(['**'])).toBe(false)
    expect(on(['*.propose'])).toBe(false)
    expect(on(['*.*'])).toBe(false)
    expect(reg.allowed({ allow: ['**'], deny: [] }).map((d) => d.name)).not.toContain('employees.list')
    expect(on(['employees.*'])).toBe(true)
    expect(on(['employees.propose'])).toBe(true)
    expect(on(['employees.**', '**'])).toBe(true)
    // Deny still wins.
    expect(on(['employees.*'], ['employees.propose'])).toBe(false)
    expect(reg.allowed({ allow: ['employees.list', '**'], deny: [] }).map((d) => d.name)).toContain('employees.list')
    expect(reg.allowed({ allow: ['employees.list', '**'], deny: [] }).map((d) => d.name)).not.toContain('employees.propose')
  })
})

describe('specs and provider names', () => {
  it('maps names and keeps a stable order', () => {
    reg.register(def('sessions.fork', { parameters: { type: 'object', properties: { title: { type: 'string' } } } }), ok)
    reg.register(def('chat.post'), ok)
    reg.register(def('mcp.linear.create-issue'), ok)
    const a = reg.specs(['sessions.fork', 'mcp.linear.create-issue', 'chat.post'])
    const b = reg.specs(['chat.post', 'sessions.fork', 'mcp.linear.create-issue', 'chat.post'])
    expect(a).toEqual(b)
    expect(a.map((s) => s.function.name)).toEqual(['chat__post', 'mcp__linear__create-issue', 'sessions__fork'])
    expect(a[2]).toEqual({
      type: 'function',
      function: {
        name: 'sessions__fork',
        description: 'does sessions.fork',
        parameters: { type: 'object', properties: { title: { type: 'string' } } },
      },
    })
    for (const s of a) expect(s.function.name).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(reg.resolveProviderName('sessions__fork')).toBe('sessions.fork')
    expect(reg.resolveProviderName('sessions.fork')).toBe('sessions.fork')
    expect(reg.resolveProviderName('nope')).toBeNull()
    expect(() => reg.specs(['nope'])).toThrow(NotFoundError)
  })

  it('shortens long names deterministically', () => {
    const long = `mcp.${'x'.repeat(40)}.${'y'.repeat(40)}`
    const pn = toProviderName(long)
    expect(pn.length).toBe(64)
    expect(pn).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(toProviderName(long)).toBe(pn)
    expect(toProviderName(`${long}z`)).not.toBe(pn)
    reg.register(def(long), ok)
    expect(reg.resolveProviderName(pn)).toBe(long)
    reg.unregister(long)
    expect(reg.resolveProviderName(pn)).toBeNull()
  })
})

describe('checkArgs', () => {
  const schema = {
    type: 'object',
    required: ['title'],
    properties: { title: { type: 'string' }, n: { type: 'integer' }, tags: { type: ['array', 'null'] }, any: {} },
  }
  it('checks object, required and top-level types', () => {
    expect(checkArgs(schema, { title: 'x', n: 2, tags: null, any: 1, extra: true })).toEqual([])
    expect(checkArgs(schema, 'x')).toEqual(['arguments must be an object'])
    expect(checkArgs(schema, [])).toEqual(['arguments must be an object'])
    expect(checkArgs(schema, {})).toEqual(['title is required'])
    expect(checkArgs(schema, { title: 1, n: 1.5, tags: 'a' })).toEqual([
      'title must be string',
      'n must be integer',
      'tags must be array or null',
    ])
  })

  it('names an argument the tool does not take when a required one is missing: most likely the same, misnamed', () => {
    expect(checkArgs(schema, { name: 'x' })).toEqual([
      'title is required',
      'name is not an argument of this tool (it takes title, n, tags, any)',
    ])
    expect(checkArgs(schema, { name: 'x', label: 'y' })[1]).toMatch(/^name, label are not arguments of this tool/)
    // An extra argument next to complete ones is left alone, as before.
    expect(checkArgs(schema, { title: 'x', extra: true })).toEqual([])
  })
})

describe('renameArgs', () => {
  const schema = (required: string, extra: Record<string, unknown> = {}) => ({
    type: 'object',
    required: [required],
    properties: { [required]: { type: 'string' }, status: { type: 'string' }, ...extra },
  })
  it('takes one misnamed field as the one required field missing, when the names are related', () => {
    expect(renameArgs(schema('customer_id'), { id: 'c1' }, false)).toEqual({ customer_id: 'c1' })
    expect(renameArgs(schema('project'), { project_id: 'g/p', status: 'open' }, false)).toEqual({
      project: 'g/p',
      status: 'open',
    })
    expect(renameArgs(schema('project_id'), { projectId: 'g/p' }, false)).toEqual({ project_id: 'g/p' })
  })
  it('takes an unrelated name only for a tool that reads', () => {
    expect(renameArgs(schema('search'), { query: 'haku' }, true)).toEqual({ search: 'haku' })
    expect(renameArgs(schema('channel'), { user: 'U0TEST0001' }, false)).toEqual({ user: 'U0TEST0001' })
  })
  it('leaves a call alone when it is not one missing field and one unknown one of the right type', () => {
    const two = { type: 'object', required: ['a', 'b'], properties: { a: { type: 'string' }, b: { type: 'string' } } }
    expect(renameArgs(two, { x: '1' }, true)).toEqual({ x: '1' })
    expect(renameArgs(schema('search'), { query: 'a', q: 'b' }, true)).toEqual({ query: 'a', q: 'b' })
    expect(renameArgs(schema('search'), { query: 5 }, true)).toEqual({ query: 5 })
    expect(renameArgs(schema('search'), { search: 'a', query: 'b' }, true)).toEqual({ search: 'a', query: 'b' })
  })
})

describe('execute', () => {
  it('runs the handler with args and context', async () => {
    const seen: unknown[] = []
    reg.register(
      def('a.echo', { parameters: { type: 'object', required: ['x'], properties: { x: { type: 'number' } } } }),
      async (args, c) => {
        seen.push(args, c.idempotencyKey, c.secrets)
        return { output: { x: args.x }, control: [{ type: 'commit', summary: 'done' }] }
      },
    )
    const res = await reg.execute('a.echo', { x: 1 }, ctx({ secrets: { TOKEN: 'sk-test' } }))
    expect(res).toEqual({ output: { x: 1 }, control: [{ type: 'commit', summary: 'done' }] })
    expect(seen).toEqual([{ x: 1 }, 'run_1:1:call_1', { TOKEN: 'sk-test' }])
  })

  it('throws NotFoundError for unknown tools', async () => {
    await expect(reg.execute('nope', {}, ctx())).rejects.toBeInstanceOf(NotFoundError)
  })

  it('runs a call whose one misnamed field is related to the missing one, and refuses an unrelated name for a write', async () => {
    const seen: unknown[] = []
    const parameters = { type: 'object', required: ['customer_id'], properties: { customer_id: { type: 'string' } } }
    reg.register(def('a.get', { parameters }), async (args) => {
      seen.push(args)
      return { output: 'ok' }
    })
    reg.register(def('a.set', { parameters, effect: 'non_idempotent' }), async () => ({ output: 'ok' }))
    expect(await reg.execute('a.get', { id: 'c1' }, ctx())).toEqual({ output: 'ok' })
    expect(seen).toEqual([{ customer_id: 'c1' }])
    expect((await reg.execute('a.set', { name: 'c1' }, ctx())).isError).toBe(true)
  })

  it('returns invalid arguments as a tool error without calling the handler', async () => {
    let called = false
    reg.register(
      def('a.b', {
        parameters: { type: 'object', properties: { x: { type: 'string' }, n: { type: 'number' } }, required: ['x', 'n'] },
      }),
      async () => {
        called = true
        return { output: null }
      },
    )
    const res = await reg.execute('a.b', {}, ctx())
    expect(res.isError).toBe(true)
    // What arrived and what to send: a model repeating `{}` couldn't tell from "x is required" alone.
    expect(res.output).toMatchObject({
      error: 'invalid arguments for a.b: x is required; n is required',
      received: '{}',
      example: { x: '…', n: 0 },
    })
    expect((res.output as { hint: string }).hint).toContain('received')
    expect(called).toBe(false)
  })

  it('fixes a number, boolean or JSON sent as a string, and leaves string fields and the rest alone', async () => {
    const seen: unknown[] = []
    reg.register(
      def('a.fix', {
        parameters: {
          type: 'object',
          properties: {
            n: { type: 'number' },
            i: { type: 'integer' },
            b: { type: 'boolean' },
            l: { type: 'array' },
            s: { type: 'string' },
            ns: { type: ['number', 'string'] },
          },
        },
      }),
      async (args) => {
        seen.push(args)
        return { output: null }
      },
    )
    const ok = await reg.execute('a.fix', { n: '120', i: ' 3 ', b: 'false', l: '["a", "b"]', s: '42', ns: '7' }, ctx())
    expect(ok.isError).toBeUndefined()
    expect(seen).toEqual([{ n: 120, i: 3, b: false, l: ['a', 'b'], s: '42', ns: '7' }])
    for (const bad of [{ n: 'soon' }, { i: '2.5' }, { b: 'yes' }, { l: '{"a": 1}' }]) {
      const res = await reg.execute('a.fix', bad, ctx())
      expect(res.isError).toBe(true)
    }
  })

  it('turns handler errors into tool errors', async () => {
    reg.register(def('a.fail'), async () => {
      throw new Error('boom')
    })
    reg.register(def('a.validation'), async () => {
      throw new ValidationError('bad input')
    })
    reg.register(def('a.empty'), async () => undefined as any)
    expect(await reg.execute('a.fail', {}, ctx())).toEqual({ output: { error: 'boom' }, isError: true })
    expect(await reg.execute('a.validation', {}, ctx())).toEqual({ output: { error: 'bad input' }, isError: true })
    expect((await reg.execute('a.empty', {}, ctx())).isError).toBe(true)
  })

  it('warns about a tool that crashed, and only notes a refusal at debug', async () => {
    const lines: LogLine[] = []
    const reg = createToolRegistry()
    reg.register(def('a.fail'), async () => {
      throw new Error('boom')
    })
    reg.register(def('a.validation'), async () => {
      throw new ValidationError('limit reached: fork depth 5 is over the limit of 4')
    })
    const logger = memoryLogger(lines)
    await reg.execute('a.fail', {}, ctx({ logger }))
    await reg.execute('a.validation', {}, ctx({ logger }))
    expect(lines.map((l) => [l.level, l.msg, l.fields.tool])).toEqual([
      ['warn', 'tool failed', 'a.fail'],
      ['debug', 'tool refused the call', 'a.validation'],
    ])
    expect(lines[1]!.fields).toMatchObject({ code: 'validation', err: 'limit reached: fork depth 5 is over the limit of 4' })
  })

  it('rethrows denied, limit and unavailable errors, and errors after abort', async () => {
    reg.register(def('a.denied'), async () => {
      throw new DeniedError('no')
    })
    reg.register(def('a.limit'), async () => {
      throw new LimitError('budget')
    })
    reg.register(def('a.down'), async () => {
      throw new UnavailableError('down')
    })
    reg.register(def('a.slow'), async (_a, c) => {
      await new Promise((_r, rej) => c.signal.addEventListener('abort', () => rej(new Error('aborted'))))
      return { output: null }
    })
    await expect(reg.execute('a.denied', {}, ctx())).rejects.toBeInstanceOf(DeniedError)
    await expect(reg.execute('a.limit', {}, ctx())).rejects.toBeInstanceOf(LimitError)
    await expect(reg.execute('a.down', {}, ctx())).rejects.toBeInstanceOf(UnavailableError)
    const ac = new AbortController()
    const p = reg.execute('a.slow', {}, ctx({ signal: ac.signal }))
    ac.abort()
    await expect(p).rejects.toThrow('aborted')
  })
})

/** A tiny McpHub fake, local to this test. */
function fakeHub(initial: McpToolInfo[]) {
  let tools = initial
  const calls: { server: string; tool: string; args: Record<string, unknown>; signal?: AbortSignal }[] = []
  let next: McpCallResult = { content: [{ type: 'text', text: 'done' }], isError: false }
  const hub: McpHub = {
    servers: () => [...new Set(tools.map((t) => t.server))],
    listTools: async (server) => tools.filter((t) => server === undefined || t.server === server),
    async callTool(server, tool, args, o) {
      calls.push({ server, tool, args, ...(o?.signal ? { signal: o.signal } : {}) })
      return next
    },
    onNotification: () => () => {},
    close: async () => {},
  }
  return {
    hub,
    calls,
    setTools: (t: McpToolInfo[]) => void (tools = t),
    respond: (r: McpCallResult) => void (next = r),
  }
}

const info = (
  server: string,
  name: string,
  inputSchema: Record<string, unknown> = { type: 'object', properties: {} },
): McpToolInfo => ({
  server,
  name,
  description: `${server} ${name}`,
  inputSchema,
})

describe('registerMcpTools', () => {
  it('registers hub tools with effects and secrets and calls through', async () => {
    const f = fakeHub([
      info('linear', 'create_issue', { type: 'object', required: ['title'] }),
      info('linear', 'list_issues'),
      info('slack', 'post'),
    ])
    reg.register(def('chat.post'), ok)
    const names = await registerMcpTools(reg, f.hub, {
      effectOf: (_s, t) => (t.startsWith('list') ? 'read' : 'non_idempotent'),
      secretsOf: (s) => (s === 'linear' ? ['LINEAR_TOKEN'] : undefined),
    })
    expect(names).toEqual(['mcp.linear.create_issue', 'mcp.linear.list_issues', 'mcp.slack.post'])
    expect(reg.get('mcp.linear.list_issues')!.def).toMatchObject({
      effect: 'read',
      source: 'mcp',
      server: 'linear',
      secrets: ['LINEAR_TOKEN'],
    })
    expect(reg.get('mcp.slack.post')!.def.effect).toBe('non_idempotent')
    expect(reg.get('mcp.slack.post')!.def.secrets).toBeUndefined()

    const c = ctx()
    expect(await reg.execute('mcp.linear.create_issue', { title: 'x' }, c)).toEqual({ output: 'done' })
    expect(f.calls).toEqual([{ server: 'linear', tool: 'create_issue', args: { title: 'x' }, signal: c.signal }])
    expect((await reg.execute('mcp.linear.create_issue', {}, c)).isError).toBe(true)
    expect(f.calls.length).toBe(1)

    f.respond({ content: [{ type: 'text', text: 'nope' }], isError: true })
    expect(await reg.execute('mcp.slack.post', {}, c)).toEqual({ output: 'nope', isError: true })
    f.respond({ content: [], structuredContent: { id: 'PAY-1' }, isError: false })
    expect(await reg.execute('mcp.slack.post', {}, c)).toEqual({ output: { id: 'PAY-1' } })
    f.respond({
      content: [
        { type: 'text', text: 'a' },
        { type: 'image', data: '' },
        { type: 'text', text: 'b' },
      ],
      isError: false,
    })
    expect(await reg.execute('mcp.slack.post', {}, c)).toEqual({ output: 'a\nb' })
  })

  it('refreshes: replaces changed tools and removes gone ones', async () => {
    const f = fakeHub([info('linear', 'a'), info('linear', 'b'), info('slack', 'post')])
    reg.register(def('chat.post'), ok)
    await registerMcpTools(reg, f.hub)
    f.setTools([{ ...info('linear', 'a'), description: 'changed' }, info('slack', 'post'), info('slack', 'read')])
    expect(await registerMcpTools(reg, f.hub, { server: 'linear' })).toEqual(['mcp.linear.a'])
    expect(reg.list().map((d) => d.name)).toEqual(['chat.post', 'mcp.linear.a', 'mcp.slack.post'])
    expect(reg.get('mcp.linear.a')!.def.description).toBe('changed')
    expect(await registerMcpTools(reg, f.hub)).toEqual(['mcp.linear.a', 'mcp.slack.post', 'mcp.slack.read'])
    f.setTools([])
    expect(await registerMcpTools(reg, f.hub)).toEqual([])
    expect(reg.list().map((d) => d.name)).toEqual(['chat.post'])
  })

  it('names tools safely', () => {
    expect(mcpToolName('linear', 'create_issue')).toBe('mcp.linear.create_issue')
    expect(mcpToolName('my server', 'do.thing')).toBe('mcp.my_server.do_thing')
  })
})
