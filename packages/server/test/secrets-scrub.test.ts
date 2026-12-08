import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ManualClock, newId } from '@mp/core'
import { fakeKey } from '@mp/secrets/fake'
import { memoryStore, type Store } from '@mp/store'
import pg from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { formatScrubReport, removedPlaceholder, scrubStoredSecrets } from '../src/secrets-scrub.ts'
import { testApp, type TestApp } from './helpers.ts'

/** `npm run secrets:scrub`: keys pasted before the harness took them out, found and replaced in what's stored. */

const OPENAI = fakeKey('sk-proj-', 80, 401)
const SLACK = fakeKey('xoxb-', 40, 402)
const OLD = fakeKey('ghp_', 36, 403)
const KEYS = [OPENAI, SLACK, OLD]
const leaks = (x: unknown) => KEYS.filter((k) => JSON.stringify(x).includes(k))

describe('scrubStoredSecrets', () => {
  let store: Store
  let clock: ManualClock
  let ids: Record<string, string>

  beforeEach(async () => {
    clock = new ManualClock(Date.UTC(2026, 10, 1))
    store = memoryStore({ clock })
    // Before `since`: an old message with a GitHub token, and an old entry with the OpenAI key (found by value later).
    const oldEntry = await store.entries.append({ parent: null, kind: 'event', content: { text: `old: ${OLD}` } })
    const olderCopy = await store.entries.append({ parent: null, kind: 'tool_result', content: { out: `cfg ${OPENAI}` } })
    clock.advance(10 * 86_400_000)
    // After: the incident. A DM event, the history (the event, a tool call with the key inline), a chat message edited.
    const event = await store.records.create(
      'event',
      {
        source: 'integration:slack',
        text: `OpenAI: ${OPENAI}`,
        payload: { text: `OpenAI: ${OPENAI}`, raw: { blocks: [OPENAI] } },
      },
      { prefix: 'evt' },
    )
    const root = await store.entries.append({
      parent: null,
      kind: 'event',
      content: { text: `Slack DM U0TEST0001: OpenAI: ${OPENAI}` },
      meta: { sessionId: 'ses_a' },
    })
    const call = await store.entries.append({
      parent: root.id,
      kind: 'tool_call',
      content: {
        name: 'env.exec',
        args: { cmd: ['sh', '-c', `OPENAI_API_KEY=${OPENAI} SLACK_BOT_TOKEN=${SLACK} npm run eval`] },
      },
      meta: { sessionId: 'ses_a' },
    })
    const other = await store.entries.append({
      parent: null,
      kind: 'user',
      content: { text: `bot token: ${SLACK}` },
      meta: { sessionId: 'ses_b' },
    })
    const msg = await store.records.create('message', { text: `here: ${SLACK}` }, { prefix: 'msg' })
    await store.records.update('message', msg.id, { text: 'edited away' })
    // Ordinary content stays as it is.
    const plain = await store.entries.append({
      parent: null,
      kind: 'user',
      content: { text: `lunch anyone? ${newId('ses')}` },
      meta: { sessionId: 'ses_c' },
    })
    ids = {
      oldEntry: oldEntry.id,
      olderCopy: olderCopy.id,
      event: event.id,
      root: root.id,
      call: call.id,
      other: other.id,
      msg: msg.id,
      plain: plain.id,
    }
  })

  it('reports counts per session and kind, never the values, and changes nothing on a dry run', async () => {
    const report = await scrubStoredSecrets(store, { since: '2026-11-05' })
    expect(report).toMatchObject({
      applied: false,
      values: 2,
      entriesBySession: { ses_a: 2, ses_b: 1 },
      recordsByKind: { event: 1, message: 1 },
      names: { OPENAI_API_KEY: 1, SLACK_BOT_TOKEN: 1 },
    })
    expect(report.changed).toBeUndefined()
    expect(leaks(report)).toEqual([])
    expect(leaks(formatScrubReport(report))).toEqual([])
    expect(formatScrubReport(report)).toContain('ses_a: 2')
    // Untouched.
    expect(leaks(await store.entries.get(ids.call!))).toEqual([OPENAI, SLACK])
    expect(leaks(await store.records.get('event', ids.event!))).toEqual([OPENAI])
  })

  it('applies: placeholders everywhere the values are, older copies and revisions included', async () => {
    const report = await scrubStoredSecrets(store, { since: '2026-11-05', apply: true })
    expect(report.changed).toEqual({ entries: 4, recordRows: 3 })
    for (const id of [ids.root, ids.call, ids.other, ids.olderCopy]) expect(leaks(await store.entries.get(id!))).toEqual([])
    expect((await store.entries.get<any>(ids.call!))!.content.args.cmd[2]).toBe(
      `OPENAI_API_KEY=${removedPlaceholder('OPENAI_API_KEY')} SLACK_BOT_TOKEN=${removedPlaceholder('SLACK_BOT_TOKEN')} npm run eval`,
    )
    // The tree is as it was.
    expect((await store.entries.path(ids.call!)).map((e) => e.id)).toEqual([ids.root, ids.call])
    expect(leaks(await store.records.get('event', ids.event!))).toEqual([])
    expect(leaks(await store.records.revisions('message', ids.msg!))).toEqual([])
    for (const k of [OPENAI, SLACK]) expect((await store.entries.search({ text: k })).total).toBe(0)
    // Before `since` and not one of the values found: left alone. Ordinary entries too.
    expect(leaks(await store.entries.get(ids.oldEntry!))).toEqual([OLD])
    expect((await store.entries.get<any>(ids.plain!))!.content.text).toMatch(/^lunch anyone\? ses_/)
    // Running it again finds nothing.
    expect((await scrubStoredSecrets(store, { since: '2026-11-05', apply: true })).values).toBe(0)
  })

  it('takes a wider window and other kinds, and refuses a bad date', async () => {
    const all = await scrubStoredSecrets(store, { since: '2026-01-01', kinds: ['event'] })
    expect(all.values).toBe(3)
    expect(all.recordsByKind).toEqual({ event: 1 })
    await expect(scrubStoredSecrets(store, { since: 'yesterday-ish' })).rejects.toThrow(/not a date/)
  })
})

// ─── The command ────────────────────────────────────────────────────────────

const cli = fileURLToPath(new URL('../src/secrets-scrub-cli.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(tsx, [cli, ...args], { env: { ...process.env, DOTENV_PATH: '/nonexistent', ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    )
  })
}

describe('npm run secrets:scrub', () => {
  it('needs --since, as a date', async () => {
    expect((await run([])).code).toBe(2)
    const bad = await run(['--since', 'last week'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--since must be a date')
  }, 30_000)
})

const DATABASE_URL = process.env.DATABASE_URL
describe.skipIf(!DATABASE_URL)('npm run secrets:scrub (Postgres)', () => {
  const schema = `mp_scrub_cli_${process.pid}`
  let t: TestApp | undefined
  afterAll(async () => {
    await t?.close()
    const pool = new pg.Pool({ connectionString: DATABASE_URL })
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  it('reports on a dry run, and replaces with --yes', async () => {
    const env = { DATABASE_URL: DATABASE_URL!, DATABASE_SCHEMA: schema, SECRETS_KEY: 'test-secrets-key-0123456789' }
    t = await testApp({ workers: false, env })
    const e = await t.a.services.store.entries.append({
      parent: null,
      kind: 'user',
      content: { text: `key ${OPENAI}` },
      meta: { sessionId: 'ses_x' },
    })
    const dry = await run(['--since', '2020-01-01', '--dry-run'], env)
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('Found 1 key-shaped value')
    expect(dry.stdout).toContain('ses_x: 1')
    expect(dry.stdout).toContain('Dry run')
    expect(leaks(dry.stdout + dry.stderr)).toEqual([])
    expect(leaks(await t.a.services.store.entries.get(e.id))).toEqual([OPENAI])

    const applied = await run(['--since', '2020-01-01', '--yes'], env)
    expect(applied.code).toBe(0)
    expect(applied.stdout).toContain('Replaced them in 1 entries')
    expect(leaks(applied.stdout + applied.stderr)).toEqual([])
    expect(leaks(await t.a.services.store.entries.get(e.id))).toEqual([])
  }, 60_000)
})
