import { openAiModel } from '@mp/model-openai'
import type { ToolResultContent } from '@mp/sessions'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'
import { quiet } from './scenarios.ts'

// Opt-in: real model calls (MP_LIVE_MODEL_TEST=1, with OPENAI_BASE_URL, OPENAI_API_KEY and MODEL set) on a real
// Postgres (TIMESCALE_TEST_URL or DATABASE_URL, a superuser's: the test makes a schema and a read-only login).
// Ana asks questions only the data answers; the employee must find its database and get the numbers right.
const ADMIN_URL = process.env.TIMESCALE_TEST_URL ?? process.env.DATABASE_URL
const live = process.env.MP_LIVE_MODEL_TEST === '1' && !!ADMIN_URL
const NAME = `mp_dblive_${process.pid}`

describe.skipIf(!live)('reading a database, live (MP_LIVE_MODEL_TEST=1)', () => {
  let t: TestApp
  let admin: pg.Pool

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: ADMIN_URL!, max: 1 })
    await admin.query(`
      create schema ${NAME};
      create table ${NAME}.customers (id int primary key, full_name text not null, country_code text not null);
      create table ${NAME}.invoices (id int primary key, customer_id int references ${NAME}.customers, state text, amount_cents int, issued_on date);
      comment on column ${NAME}.invoices.state is 'draft, sent, settled or void';
      insert into ${NAME}.customers values (1, 'Ana', 'RS'), (2, 'Bo', 'DE'), (3, 'Cy', 'DE');
      insert into ${NAME}.invoices select i, 1 + i % 3, (array['settled', 'sent', 'void'])[1 + i % 3], i * 100, date '2026-01-01' + i from generate_series(1, 60) i;
      create role ${NAME} login password 'fake-reader-pass';
      grant usage on schema ${NAME} to ${NAME};
      grant select on all tables in schema ${NAME} to ${NAME};
    `)
    const { OPENAI_BASE_URL, OPENAI_API_KEY, MODEL } = process.env
    if (!OPENAI_BASE_URL || !OPENAI_API_KEY || !MODEL) throw new Error('set OPENAI_BASE_URL, OPENAI_API_KEY and MODEL')
    const model = openAiModel({
      baseUrl: OPENAI_BASE_URL,
      apiKey: OPENAI_API_KEY,
      model: MODEL,
      maxRetries: 1,
      timeoutMs: 170_000,
    })
    t = await testApp({ workers: true, overrides: { model } })
  }, 60_000)
  afterAll(async () => {
    await t?.close()
    await admin?.query(`drop schema ${NAME} cascade; drop owned by ${NAME}; drop role ${NAME}`)
    await admin?.end()
  })

  it('answers from the data, and keeps the query for next time', { timeout: 900_000 }, async () => {
    const s = t.a.services
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const url = new URL(ADMIN_URL!)
    url.username = NAME
    url.password = 'fake-reader-pass'
    const add = (u: string) =>
      t.req('POST', '/api/databases', {
        employeeId: employee.id,
        name: 'billing',
        url: u,
        description: 'Customers and their invoices',
      })
    // The superuser's own URL isn't accepted; the reader's is.
    expect((await add(ADMIN_URL!)).status).toBe(422)
    expect((await add(url.toString())).status).toBe(201)

    const ana = await t.as((await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', access: 'member' })).id)
    const general = (await s.chat.channelByName('general'))!.id
    const ask = async (text: string, threadId?: string) => {
      const seen = threadId ? (await t.req('GET', `/api/chat/threads/${threadId}`)).body.replies.length : 0
      const m = await t.req('POST', `/api/chat/channels/${general}/messages`, { text, ...(threadId ? { threadId } : {}) }, ana)
      const id = threadId ?? m.body.id
      await quiet(t, 400_000)
      const { replies } = (await t.req('GET', `/api/chat/threads/${id}`)).body
      return {
        id,
        text: replies
          .slice(seen)
          .map((r: any) => String(r.data.text))
          .join('\n') as string,
      }
    }

    const { rows } = await admin.query(
      `select sum(amount_cents)::int as cents from ${NAME}.invoices i join ${NAME}.customers c on c.id = i.customer_id where state = 'sent' and country_code = 'DE'`,
    )
    const first = await ask(
      '@meatless how much, in total, is on invoices we sent to customers in Germany that are not settled yet? Amount please. Also save that query so that we can ask it again for other countries.',
    )
    const calls = async () => {
      const out: { name: string; output: string; isError: boolean }[] = []
      for (const session of (await s.records.query('session', { where: { employeeId: employee.id } })).items)
        for (const run of await s.sessions.runs({ sessionId: session.id }))
          for (const e of await s.sessions.runHistory(run.id))
            if (e.kind === 'tool_result' && e.meta.runId === run.id) {
              const c = e.content as unknown as ToolResultContent
              out.push({ name: c.name, output: JSON.stringify(c).slice(0, 400), isError: c.isError === true })
            }
      return out
    }
    const made = await calls()
    console.log(
      first.text,
      '\n',
      made
        .filter((c) => /^(db|queries|tools|code)/.test(c.name))
        .map((c) => `${c.name} ${c.output}`)
        .join('\n'),
    )
    const euros = rows[0].cents / 100
    expect(first.text.replace(/[,\s]/g, '')).toMatch(new RegExp(`${euros}|${rows[0].cents}`))
    const saved = await s.databases.queries.search(employee.id)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.data.params.length).toBeGreaterThan(0)

    // A table of it is a page that reads the database itself, not a copy of today's rows.
    const page = await ask(
      '@meatless create me an artifact with the customers who have settled invoices, and how much each paid',
      first.id,
    )
    const [artifact] = await s.artifacts.list({ ownerEmployeeId: employee.id })
    expect(artifact, page.text).toBeTruthy()
    expect(Object.keys(artifact!.data.capabilities?.query ?? {}).length, page.text).toBeGreaterThan(0)
    const boss = await t.admin()
    const run = () =>
      t.req('POST', `/api/artifacts/${artifact!.id}/rpc`, { op: 'query.run', args: { name: 'p1', fresh: true } }, boss.headers)
    expect((await run()).body.result.rows.length).toBeGreaterThan(0)
    const again = await ask('@meatless does that table update itself?', first.id)
    console.log('PAGE', page.text, 'UPDATES?', again.text)
    expect(again.text).toMatch(/yes|live|itself|automatic|every \d+|refresh/i)
  })
})
