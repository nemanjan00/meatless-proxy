import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import {
  MAX_START_COMMANDS,
  fakeRuntime,
  invalidStart,
  invalidTerminalSize,
  isStartLaunch,
  shQuote,
  startArgv,
  startCommandsOf,
  startLogsArgv,
} from '../src/index.ts'

const run = promisify(execFile)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mp-start-'))
  dirs.push(d)
  return d
}
/** Runs a launcher argv with the local `sh`, as `docker exec` would in a container. */
const sh = (argv: string[]) => run(argv[0]!, argv.slice(1), { timeout: 10_000 })

afterAll(async () => {
  // Stops whatever the launches left running, then removes their directories.
  for (const d of dirs) {
    await sh(startArgv([], { dir: d })).catch(() => undefined)
    rmSync(d, { recursive: true, force: true })
  }
})

describe('start commands', () => {
  it('validates the list', () => {
    expect(invalidStart(undefined)).toEqual([])
    expect(invalidStart(['node server.js'])).toEqual([])
    expect(invalidStart('node server.js')).toEqual(['start must be a list of shell commands'])
    expect(invalidStart([''])).toHaveLength(1)
    expect(invalidStart([1])).toHaveLength(1)
    expect(invalidStart(['a\0b'])).toHaveLength(1)
    expect(invalidStart(['x'.repeat(3000)])).toHaveLength(1)
    expect(invalidStart(Array.from({ length: MAX_START_COMMANDS + 1 }, () => 'true'))).toContain(
      `at most ${MAX_START_COMMANDS} start commands`,
    )
  })

  it('quotes for sh, and recognizes its own launcher', () => {
    expect(shQuote("it's")).toBe(`'it'\\''s'`)
    const argv = startArgv(['node a.js', 'node b.js'])
    expect(isStartLaunch(argv)).toBe(true)
    expect(startCommandsOf(argv)).toEqual(['node a.js', 'node b.js'])
    expect(isStartLaunch(['sh', '-c', 'true'])).toBe(false)
  })

  it('supervises a command: restarts it when it crashes, with a doubling backoff, and logs each run', async () => {
    const d = tmp()
    const marks = join(d, 'runs')
    // A command that crashes at once: runs at ~0s, ~1s, ~3s (waits 1, 2, capped at 2), quotes and all.
    const cmd = `echo "run's output"; echo x >> ${shQuote(marks)}; exit 3`
    const r = await sh(startArgv([cmd], { dir: d, backoff: { firstS: 1, maxS: 2, resetAfterS: 60 } }))
    expect(r.stdout.trim()).toBe('started 1')
    await sleep(3600)
    const runs = readFileSync(marks, 'utf8').trim().split('\n').length
    expect(runs).toBeGreaterThanOrEqual(3)
    expect(runs).toBeLessThanOrEqual(4)
    const log = readFileSync(join(d, '0.log'), 'utf8')
    expect(log).toContain("run's output")
    expect(log).toMatch(/exited with code 3; restarting in 1s/)
    expect(log).toMatch(/exited with code 3; restarting in 2s/)
    // The logs, as env.logs reads them.
    const logs = await sh(startLogsArgv(50, d))
    expect(logs.stdout).toContain(`── start: ${cmd}`)
    expect(logs.stdout).toContain("run's output")
  }, 15_000)

  it('a new launch stops the commands an earlier one started; an empty one stops them all', async () => {
    const d = tmp()
    const marks = join(d, 'ticks')
    const ticking = `while :; do echo t >> ${shQuote(marks)}; sleep 0.2; done`
    await sh(startArgv([ticking], { dir: d }))
    await sleep(600)
    await sh(startArgv([], { dir: d }))
    // Stopped means the file stops growing; a slow machine may need a moment to get there.
    let after = -1
    for (let i = 0; i < 20; i++) {
      const before = readFileSync(marks, 'utf8').length
      await sleep(500)
      after = readFileSync(marks, 'utf8').length
      if (after === before) break
    }
    await sleep(600)
    expect(readFileSync(marks, 'utf8').length).toBe(after)
    expect(readFileSync(join(d, 'pids'), 'utf8')).toBe('')
  }, 10_000)
})

describe('the fake runtime: terminals and starting stopped environments', () => {
  it('plays a shell on a TTY: echoes input, records resizes, ends on exit', async () => {
    const rt = fakeRuntime()
    const env = await rt.createEnv({ name: 'term', image: 'alpine:3' })
    const out: string[] = []
    const t = await rt.terminal(env.id, ['sh'], { cols: 100, rows: 30, onOutput: (x) => out.push(x) })
    await t.write('ls\r')
    await t.resize(120, 40)
    await expect(t.resize(0, 40)).rejects.toThrow(/cols/)
    expect(rt.terminals[0]).toMatchObject({ cols: 100, rows: 30, resizes: [{ cols: 120, rows: 40 }] })
    await t.write('exit\n')
    expect(await t.exited).toEqual({ exitCode: 0 })
    expect(out.join('')).toContain('ls')
    await expect(rt.terminal(env.id, ['sh'], { cols: 5000 })).rejects.toThrow(/cols/)
    expect(invalidTerminalSize(80, 24)).toBeNull()
  })

  it('starts a stopped environment again with a new start time; a missing one is not found', async () => {
    const rt = fakeRuntime()
    const env = await rt.createEnv({ name: 'again', image: 'alpine:3' })
    rt.stop(env.id)
    const info = await rt.startEnv(env.id)
    expect(info.status).toBe('running')
    expect(info.startedAt).not.toBe(env.startedAt)
    await expect(rt.startEnv('env_nope')).rejects.toThrow(/not found|environment/)
  })
})
