/**
 * Code mode with the real drivers: python3 and node on this machine stand in for the sandbox container (the
 * drivers are the programs that run there). Skipped when python3 isn't installed; the pandas case also needs pandas.
 * The container itself is covered by packages/server/test/sandbox-docker.test.ts (MP_DOCKER_TEST=1).
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContainerRuntime, Process } from '@mp/containers'
import { afterAll, describe, expect, it } from 'vitest'
import { Kernel, type CellTools, type Language, type ToolBinding, type ToolReply } from '../src/index.ts'

const has = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const PYTHON = has('python3', ['--version'])
const PANDAS = PYTHON && has('python3', ['-c', 'import pandas'])

const dir = mkdtempSync(join(tmpdir(), 'mp-code-mode-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A runtime whose `spawn` runs the command on this machine, in `dir`. */
const hostRuntime = {
  async spawn(_envId: string, cmd: string[], o: { onOutput?: (c: { stream: 'stdout' | 'stderr'; text: string }) => void } = {}) {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd: dir })
    child.stdout.setEncoding('utf8').on('data', (t: string) => o.onOutput?.({ stream: 'stdout', text: t }))
    child.stderr.setEncoding('utf8').on('data', (t: string) => o.onOutput?.({ stream: 'stderr', text: t }))
    const exited = new Promise<{ exitCode: number | null }>((r) => child.on('close', (code) => r({ exitCode: code })))
    const proc: Process = {
      write: (d) =>
        new Promise((resolve, reject) =>
          child.stdin.writable ? child.stdin.write(d, (e) => (e ? reject(e) : resolve())) : reject(new Error('ended')),
        ),
      end: () => child.stdin.end(),
      exited,
      kill: async () => {
        child.kill('SIGKILL')
        await exited
      },
    }
    return proc
  },
} as unknown as ContainerRuntime

const bind = (name: string, path: string[], params: ToolBinding['params'] = [], writes = false): ToolBinding => ({
  name,
  path,
  summary: `${name} summary.`,
  doc: `${name} does things.`,
  python: `tools.${path.join('.')}(*, ${params.map((p) => `${p.py}: ${p.pytype}`).join(', ')}) -> Any`,
  node: `await tools.${path.join('.')}({ ${params.map((p) => p.name).join(', ')} })`,
  params,
  writes,
})

const REFUSED = "sessions.finish can't be called from code: call it directly"

/** Fake tools: rows of a table, a lookup of names, a failing one; every call is recorded. */
function fakeTools(n = 3000) {
  const calls: { name: string; args: unknown }[] = []
  const tools: CellTools = {
    bindings: [
      {
        ...bind(
          'mcp.shop_db.rows',
          ['shop_db', 'rows'],
          [
            { name: 'sql', py: 'sql', pytype: 'str', required: true },
            { name: 'from', py: 'from_', pytype: 'int' },
          ],
        ),
        aliases: [['mcp', 'shop_db', 'rows']],
      },
      bind('directory.names', ['directory', 'names']),
      bind('chat.post', ['chat', 'post'], [{ name: 'text', py: 'text', pytype: 'str', required: true }], true),
      {
        ...bind('sessions.finish', ['sessions', 'finish'], [{ name: 'output', py: 'output', pytype: 'str', required: true }]),
        refused: REFUSED,
      },
    ],
    async call(name, args): Promise<ToolReply> {
      calls.push({ name, args })
      if (name === 'mcp.shop_db.rows')
        return { ok: true, value: Array.from({ length: n }, (_, i) => ({ id: i, customer: i % 3, amount: (i % 7) + 1 })) }
      if (name === 'directory.names')
        return {
          ok: true,
          value: [
            { customer: 0, name: 'Ana' },
            { customer: 1, name: 'Bo' },
            { customer: 2, name: 'Cy' },
          ],
        }
      return { ok: false, error: `${name} changes things outside your files` }
    },
  }
  return { tools, calls }
}

const kernels: Kernel[] = []
afterAll(async () => {
  for (const k of kernels) await k.kill()
})
const start = async (language: Language) => {
  const k = await Kernel.start(hostRuntime, 'local', language, { maxChars: 20_000 })
  kernels.push(k)
  return k
}
const done = (o: Awaited<ReturnType<Kernel['run']>>) => {
  if (o.kind !== 'done') throw new Error(`cell ${o.kind}: ${o.rawStderr}`)
  return o.frame
}

describe.skipIf(!PYTHON)('code mode in the Python driver', () => {
  it('calls tools by name, with signatures and docs, and returns their values', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(10)
    const f = done(
      await k.run(
        [
          'import inspect',
          "rows = tools.shop_db.rows(sql='select 1', from_=5)",
          "print(len(rows), rows[0]['amount'])",
          'print(inspect.signature(tools.shop_db.rows))',
          'print(tools.describe("mcp.shop_db.rows").splitlines()[0])',
          "print([t['call'] for t in tools.search('names')])",
          'tools.directory.names()[1]["name"]',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('10 1')
    expect(f.stdout).toContain('(*, sql: str, from_: int = None)')
    expect(f.stdout).toContain('tools.shop_db.rows(*, sql: str, from_: int) -> Any')
    expect(f.stdout).toContain("['tools.directory.names']")
    expect(f.result).toBe("'Bo'")
    // `from_` goes out under the schema's own name.
    expect(calls[0]).toEqual({ name: 'mcp.shop_db.rows', args: { sql: 'select 1', from: 5 } })
  })

  it('answers to the tools.mcp.<server>.<tool> alias too, and search shows both forms', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(2)
    const f = done(
      await k.run(
        [
          "print(len(tools.mcp.shop_db.rows(sql='select 1')))",
          'print(tools.mcp.shop_db.rows is tools.shop_db.rows)',
          "print(tools.describe('tools.mcp.shop_db.rows').splitlines()[0])",
          "tools.search('rows')[0]",
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('2\nTrue\ntools.shop_db.rows(')
    expect(f.result).toContain("'call': 'tools.shop_db.rows'")
    expect(f.result).toContain("'also': ['tools.mcp.shop_db.rows']")
    expect(calls).toEqual([{ name: 'mcp.shop_db.rows', args: { sql: 'select 1' } }])
  })

  it('describes a tool named with - for _ in its server and without mcp., and suggests one of that name elsewhere', async () => {
    const k = await start('python')
    const f = done(
      await k.run(
        [
          "print(tools.describe('shop-db.rows').splitlines()[0])",
          'try:',
          "    tools.describe('mcp.other.shop__rows')",
          'except tools.ToolError as e:',
          '    print(e)',
        ].join('\n'),
        10_000,
        undefined,
        fakeTools(1).tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('tools.shop_db.rows(*, sql')
    expect(f.stdout).toContain('no tool mcp.other.shop__rows here: did you mean tools.shop_db.rows? tools.search() lists them')
  })

  it('calls a tool by its name with tools.call, and an unknown name raises ToolError', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(3)
    const f = done(
      await k.run(
        [
          "print(len(tools.call('mcp.shop_db.rows', {'sql': 'select 1'})))",
          "print(len(tools.call('shop-db.rows', sql='select 2')))",
          'try:',
          "    tools.call('mcp.other.shop__rows', {})",
          'except tools.ToolError as e:',
          '    print(e)',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('3\n3\n')
    expect(f.stdout).toContain('no tool mcp.other.shop__rows here: did you mean tools.shop_db.rows?')
    expect(calls).toEqual([
      { name: 'mcp.shop_db.rows', args: { sql: 'select 1' } },
      { name: 'mcp.shop_db.rows', args: { sql: 'select 2' } },
    ])
  })

  it('raises ToolError with the tool’s message, and the cell can catch it', async () => {
    const k = await start('python')
    const { tools } = fakeTools()
    const f = done(
      await k.run(
        "try:\n    tools.chat.post(text='hi')\nexcept tools.ToolError as e:\n    print('refused:', e)\n'ok'",
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.stdout).toContain('refused: chat.post changes things outside your files')
    const g = done(await k.run("tools.chat.post(text='hi')", 10_000, undefined, tools))
    expect(g.error).toContain('ToolError: chat.post changes things outside your files')
  })

  it('ends the token with the cell: a thread of an earlier cell is refused, and so is a forged token', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(1)
    done(
      await k.run(
        [
          'import threading, time',
          'late = []',
          'def later():',
          '    time.sleep(0.3)',
          '    try:',
          '        tools.directory.names()',
          '    except Exception as e:',
          '        late.append(str(e))',
          'threading.Thread(target=later).start()',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    // The thread wakes up while the next cell runs: it still doesn't get that cell's token.
    const f = done(await k.run('time.sleep(0.6)\nlate', 10_000, undefined, tools))
    expect(f.result).toContain('this thread is from an earlier cell')
    expect(calls).toHaveLength(0)
    // A call forged straight on the driver's channel, with a token that isn't this cell's, is refused.
    const g = done(
      await k.run(
        [
          'import json, sys',
          "driver = sys.modules['__main__']",
          "driver.frame({'call': 999, 'cell': 1, 'token': 'f' * 32, 'tool': 'directory.names', 'args': {}})",
          'json.loads(driver.proto_in.readline())',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(g.error).toBeUndefined()
    expect(g.result).toContain('this tool token is not valid')
    expect(calls).toHaveLength(0)
  })

  it('a tool code may never call fails with the reason, a missing one says so, and search offers neither', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(1)
    const f = done(
      await k.run(
        [
          'out = []',
          'try:',
          "    tools.sessions.finish(output='placeholder')",
          'except tools.ToolError as e:',
          "    out.append('refused: %s' % e)",
          'try:',
          '    tools.sessions.list(limit=100, offset=0)',
          'except tools.ToolError as e:',
          "    out.append('missing: %s' % e)",
          "out.append(hasattr(tools.sessions, 'list'))",
          "out.append(getattr(tools, 'nowhere', 'default'))",
          "out.append(getattr(tools, 'shop-db') is tools.shop_db and tools['shop-db'] is tools.shop_db and getattr(tools.mcp, 'shop-db') is tools.mcp.shop_db)",
          "out.append([t['tool'] for t in tools.search('')])",
          "out.append(tools.describe('sessions.finish').splitlines()[0])",
          'out',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.result).toContain(`refused: ${REFUSED}`)
    expect(f.result).toContain("missing: tools.sessions.list: no such tool here (not in this session's tools)")
    expect(f.result).toContain("False, 'default', True")
    expect(f.result).toContain("['mcp.shop_db.rows', 'directory.names', 'chat.post']")
    expect(f.result).toContain('tools.sessions.finish(*, output: str) -> Any')
    // Refused in the cell: nothing reached the harness.
    expect(calls).toHaveLength(0)
    const g = done(await k.run('tools.sessions.list(limit=100)', 10_000, undefined, tools))
    expect(g.error).toContain('NoToolError: tools.sessions.list: no such tool here')
    expect(g.error).not.toContain("'_Namespace' object has no attribute")
  })

  it('without tools the kernel behaves as before', async () => {
    const k = await start('python')
    const f = done(await k.run('1 + 1', 10_000))
    expect(f.result).toBe('2')
    expect(done(await k.run("'tools' in globals()", 10_000)).result).toBe('False')
  })

  it.skipIf(!PANDAS)('joins thousands of rows from two tools in pandas and writes a file, returning a summary', async () => {
    const k = await start('python')
    const { tools, calls } = fakeTools(3000)
    const f = done(
      await k.run(
        [
          'import os, pandas as pd',
          "orders = pd.DataFrame(tools.shop_db.rows(sql='select * from orders'))",
          'names = pd.DataFrame(tools.directory.names())',
          "out = orders.merge(names, on='customer')",
          "os.makedirs('tmp', exist_ok=True)",
          "out.to_csv('tmp/out.csv', index=False)",
          "{'rows': len(out), 'total': int(out.amount.sum())}",
        ].join('\n'),
        30_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.result).toMatch(/'rows': 3000/)
    expect(calls.map((c) => c.name)).toEqual(['mcp.shop_db.rows', 'directory.names'])
    const csv = readFileSync(join(dir, 'tmp/out.csv'), 'utf8').trim().split('\n')
    expect(csv).toHaveLength(3001)
    expect(csv[0]).toBe('id,customer,amount,name')
  })
})

describe('code mode in the Node driver', () => {
  it('calls tools with one object of arguments and awaits their values', async () => {
    const k = await start('node')
    const { tools, calls } = fakeTools(4)
    const f = done(
      await k.run(
        [
          "const rows = await tools.shop_db.rows({ sql: 'select 1', from: 2 })",
          'const names = await tools.directory.names()',
          "console.log(rows.length, names[2].name, tools.search('rows')[0].call)",
          "console.log(tools.describe('tools.shop_db.rows').split('\\n')[0])",
          'let err',
          "try { await tools.chat.post({ text: 'hi' }) } catch (e) { err = e.name + ': ' + e.message }",
          'err',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('4 Cy tools.shop_db.rows')
    expect(f.stdout).toContain('await tools.shop_db.rows({ sql, from })')
    expect(f.result).toContain('ToolError: chat.post changes things outside your files')
    expect(calls.slice(0, 2)).toEqual([
      { name: 'mcp.shop_db.rows', args: { sql: 'select 1', from: 2 } },
      { name: 'directory.names', args: {} },
    ])
  })

  it('answers to the tools.mcp.<server>.<tool> alias too, and search shows both forms', async () => {
    const k = await start('node')
    const { tools, calls } = fakeTools(2)
    const f = done(
      await k.run(
        [
          "console.log((await tools.mcp.shop_db.rows({ sql: 'select 1' })).length, tools.mcp.shop_db.rows === tools.shop_db.rows)",
          "console.log(tools.describe('tools.mcp.shop_db.rows').split('\\n')[0])",
          "JSON.stringify(tools.search('rows')[0])",
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('2 true\nawait tools.shop_db.rows(')
    expect(f.result).toContain('"call":"tools.shop_db.rows"')
    expect(f.result).toContain('"also":["tools.mcp.shop_db.rows"]')
    expect(calls).toEqual([{ name: 'mcp.shop_db.rows', args: { sql: 'select 1' } }])
  })

  it('describes a tool named with - for _ in its server and without mcp., and suggests one of that name elsewhere', async () => {
    const k = await start('node')
    const f = done(
      await k.run(
        [
          "console.log(tools.describe('shop-db.rows').split('\\n')[0])",
          "let err; try { tools.describe('mcp.other.shop__rows') } catch (e) { err = e.message }",
          'err',
        ].join('\n'),
        10_000,
        undefined,
        fakeTools(1).tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('await tools.shop_db.rows({ sql, from })')
    expect(f.result).toContain('no tool mcp.other.shop__rows here: did you mean tools.shop_db.rows? tools.search() lists them')
  })

  it('calls a tool by its name with tools.call, and an unknown name rejects with ToolError', async () => {
    const k = await start('node')
    const { tools, calls } = fakeTools(3)
    const f = done(
      await k.run(
        [
          "console.log((await tools.call('mcp.shop_db.rows', { sql: 'select 1' })).length)",
          "let err; try { await tools.call('mcp.other.shop__rows', {}) } catch (e) { err = e.name + ': ' + e.message }",
          'err',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    expect(f.stdout).toContain('3')
    expect(f.result).toContain('ToolError: no tool mcp.other.shop__rows here: did you mean tools.shop_db.rows?')
    expect(calls).toEqual([{ name: 'mcp.shop_db.rows', args: { sql: 'select 1' } }])
  })

  it('a tool code may never call rejects with the reason, a missing one says so, and search offers neither', async () => {
    const k = await start('node')
    const { tools, calls } = fakeTools(1)
    const f = done(
      await k.run(
        [
          'const out = []',
          "try { await tools.sessions.finish({ output: 'placeholder' }) } catch (e) { out.push(e.name + ': ' + e.message) }",
          'try { await tools.sessions.list({ limit: 100 }) } catch (e) { out.push(e.name + ": " + e.message) }',
          "out.push('list' in tools.sessions, typeof (await tools.directory), JSON.stringify(Object.keys(tools)))",
          "out.push(tools.search('').map((t) => t.tool).join(','))",
          "out.push(tools['shop-db'] === tools.shop_db && tools.mcp['shop-db'] === tools.mcp.shop_db)",
          'console.log(JSON.stringify(out))',
        ].join('\n'),
        10_000,
        undefined,
        tools,
      ),
    )
    expect(f.error).toBeUndefined()
    const out = JSON.parse(f.stdout)
    expect(out[0]).toBe(`ToolError: ${REFUSED}`)
    expect(out[1]).toContain("ToolError: tools.sessions.list: no such tool here (not in this session's tools)")
    expect(out.slice(2, 5)).toEqual([false, 'object', '["shop_db","mcp","directory","chat","sessions"]'])
    expect(out[5]).toBe('mcp.shop_db.rows,directory.names,chat.post')
    // A server by its real name (with a hyphen) reaches the same binding.
    expect(out[6]).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('refuses calls after the cell ended, and keeps working in later cells', async () => {
    const k = await start('node')
    const { tools, calls } = fakeTools(2)
    done(
      await k.run(
        'globalThis.late = null; setTimeout(() => tools.directory.names().catch((e) => { globalThis.late = e.message }), 200); 1',
        10_000,
        undefined,
        tools,
      ),
    )
    // The timer fires while the next cell runs: it keeps its own cell's expired token.
    const f = done(await k.run('await new Promise((r) => setTimeout(r, 400)); late', 10_000, undefined, tools))
    expect(f.result).toContain('tool calls only work while the cell')
    expect(calls).toHaveLength(0)
    expect(done(await k.run('(await tools.directory.names()).length', 10_000, undefined, tools)).result).toBe('3')
  })
})
