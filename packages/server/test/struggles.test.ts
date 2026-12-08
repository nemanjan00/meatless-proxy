import type * as Api from '@mp/api'
import type { RunResponse } from '@mp/sessions'
import { afterEach, describe, expect, it } from 'vitest'
import { Housekeeping } from '../src/housekeeping/index.ts'
import { isAdmission, isCorrection, isNudge, sameRequest, strugglesLine, waitText } from '../src/housekeeping/struggles.ts'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

const MIN = 60_000

/** An app with an employee (Bo), people (Ana, Cyd) and helpers to lay down what happened in its runs. */
async function setup(env: Record<string, string> = {}) {
  const t = await testApp({ workers: false, env, script: () => 'People waited on Bo this week.' })
  apps.push(t)
  const s = t.a.services
  const hk = new Housekeeping(s)
  const bo = await s.directory.employees.create({ name: 'Bo' })
  const ana = await s.directory.contacts.create({ name: 'Ana', kind: 'person', status: 'active' })
  const cyd = await s.directory.contacts.create({ name: 'Cyd', kind: 'person', status: 'active' })
  const base = Date.now() - 3 * 60 * MIN
  const iso = (min: number) => new Date(base + min * MIN).toISOString()
  let n = 0
  /** A message from `who` in thread `thread` at `min` minutes. */
  const message = (who: string, thread: string, min: number, text: string) =>
    s.records.create('event', {
      source: 'chat',
      type: 'message.posted',
      dedupeKey: `m${n++}`,
      subject: { system: 'mp', id: thread },
      subjectKey: `mp:${thread}`,
      actorContactId: who,
      text: `#lunch ${text}`,
      payload: { channelId: 'chn_lunch', text },
      routed: true,
      receivedAt: iso(min),
    })
  /** A run the message started, with what its response times say, and messages that reached it while it worked. */
  const run = async (
    eventId: string,
    who: string,
    min: number,
    r: Partial<RunResponse>,
    more: { requests?: string[]; paused?: string } = {},
  ) => {
    const session = await s.sessions.create({ employeeId: bo.id, title: `Work ${n++}`, toolset: [], entries: [] })
    const created = await s.sessions.createRun({
      sessionId: session.id,
      cause: { type: 'event', eventId, source: 'chat' },
      requesterId: who,
    })
    await s.sessions.updateRun(created.id, {
      response: { askedAt: iso(min), personId: who, channel: 'chn_lunch', channelName: '#lunch', ...r },
      ...(more.requests ? { requests: more.requests.map((eventId) => ({ eventId, requesterId: who, at: iso(min) })) } : {}),
    })
    if (more.paused) await s.sessions.transition(created.id, 'queued', 'paused', { pauseReason: more.paused })
    return created
  }
  const review = async () => {
    // A manual run's slot is the millisecond it was asked for.
    await new Promise((r) => setTimeout(r, 2))
    const admin = await t.admin()
    const { run } = await hk.runNow(bo.id, 'review', admin.contactId)
    return (await hk.execute(run.id))!
  }
  return { t, s, hk, bo, ana, cyd, iso, message, run, review }
}

describe('the struggle report', () => {
  it('finds requests without a reply or with a slow one, asking again, corrections, missing access and waiting', async () => {
    const { t, s, bo, ana, cyd, iso, message, run, review } = await setup()

    // Thread 1: Ana's question got its first reply after 40 minutes; later she says it was wrong.
    const q1 = await message(ana.id, 'thr_1', 0, 'lunch anyone?')
    await run(q1.id, ana.id, 0, { firstReplyAt: iso(40), firstReplyS: 40 * 60, doneS: 45 * 60, outcome: 'replied' })
    const fix = await message(ana.id, 'thr_1', 50, "That's wrong, the place is closed on Mondays.")
    const r3 = await run(fix.id, ana.id, 50, { firstReplyAt: iso(51), firstReplyS: 60, doneS: 90, outcome: 'replied' })

    // Thread 2: no reply; she nudges, then sends the same request again; the run hit missing access.
    const q2 = await message(ana.id, 'thr_2', 0, 'Can you book a table for four at the vegan place?')
    const nudge = await message(ana.id, 'thr_2', 10, 'any update?')
    const again = await message(ana.id, 'thr_2', 20, 'Can you book a table for four at the vegan place please')
    const r2 = await run(q2.id, ana.id, 0, { doneS: 30 * 60, outcome: 'unanswered' }, { requests: [nudge.id, again.id] })
    await s.store.entries.append({
      parent: null,
      kind: 'tool_result',
      content: {
        toolCallId: 'c',
        name: 'mcp.slack.post_message',
        output: { error: 'slack said: not_in_channel' },
        isError: true,
      },
      meta: { employeeId: bo.id, sessionId: r2.data.sessionId, runId: r2.id },
    })

    // Thread 3: Cyd says "wrong" before Bo ever answered there: not a correction of Bo. A nudge hours later isn't
    // asking again either.
    const c1 = await message(cyd.id, 'thr_3', 0, 'Is this the wrong channel for lunch plans?')
    await run(c1.id, cyd.id, 0, { firstReplyAt: iso(1), firstReplyS: 60, doneS: 60, outcome: 'replied' })
    const late = await message(cyd.id, 'thr_3', 150, '?')
    await run(late.id, cyd.id, 150, { firstReplyAt: iso(151), firstReplyS: 30, doneS: 40, outcome: 'replied' })

    // Bo admits a mistake in the run of the correction.
    await s.store.entries.append({
      parent: null,
      kind: 'assistant',
      content: { text: "You're right, the Monday closure was missing. I'll pick another place.", toolCalls: [] },
      meta: { employeeId: bo.id, sessionId: r3.data.sessionId, runId: r3.id },
    })

    // Thread 4: a run Ana waits on is paused, with no reply yet.
    const q4 = await message(ana.id, 'thr_4', 100, 'order the cake')
    const paused = await run(q4.id, ana.id, 100, {}, { paused: 'reached 40 model calls in one run' })

    const done = await review()
    const st = done.data.report!.signals.struggles!
    expect(st.counts).toEqual({ no_reply: 1, slow_reply: 1, repeated: 2, correction: 2, missing_access: 1, waiting: 1 })
    const of = (k: Api.StruggleKind) => st.items.filter((i) => i.kind === k)
    expect(of('no_reply')).toEqual([
      expect.objectContaining({
        personName: 'Ana',
        where: '#lunch',
        sessionId: r2.data.sessionId,
        quote: 'Can you book a table for four at the vegan place?',
      }),
    ])
    expect(of('slow_reply')[0]).toMatchObject({ text: 'first reply after 40 min', personName: 'Ana' })
    expect(of('repeated').map((i) => i.text)).toEqual(
      expect.arrayContaining(['asked again after 10 min without a reply', 'sent the same request again after 20 min']),
    )
    expect(of('correction').map((i) => i.text)).toEqual(
      expect.arrayContaining(['said it was wrong or incomplete', 'it said it had been wrong']),
    )
    expect(of('correction').every((i) => i.personName === 'Ana')).toBe(true)
    expect(of('missing_access')[0]).toMatchObject({ text: 'mcp.slack.post_message failed for missing access', personName: 'Ana' })
    expect(of('waiting')[0]).toMatchObject({ runId: paused.id, personName: 'Ana' })
    expect(of('waiting')[0]!.text).toMatch(/^paused for 1 h \d+ min, no reply yet$/)

    // The report leads with it, without quoting anyone; admins get an inbox item of its own.
    const sg = done.data.report!.suggestions[0]!
    expect(sg.kind).toBe('struggles')
    expect(sg.text).toContain('1 request got no reply, 1 slow first reply, 2 times people asked again, 2 corrections')
    expect(done.data.report!.text).not.toContain('vegan place')
    const inbox = await t.req('GET', '/api/inbox')
    expect(inbox.body.find((i: Api.InboxItem) => i.id === `housekeeping:${done.id}:struggles`)).toMatchObject({
      type: 'housekeeping',
      title: 'Struggles: Bo',
    })
  })

  it('counts a reply as slow only past REVIEW_SLOW_REPLY_MINUTES, and finds nothing in a quiet week', async () => {
    const { ana, iso, message, run, review } = await setup({ REVIEW_SLOW_REPLY_MINUTES: '60' })
    expect((await review()).data.report!.signals.struggles).toEqual({
      counts: { no_reply: 0, slow_reply: 0, repeated: 0, correction: 0, missing_access: 0, waiting: 0 },
      items: [],
    })
    const q = await message(ana.id, 'thr_1', 0, 'lunch anyone?')
    await run(q.id, ana.id, 0, { firstReplyAt: iso(40), firstReplyS: 40 * 60, doneS: 45 * 60, outcome: 'replied' })
    const done = await review()
    expect(done.data.report!.signals.struggles!.counts.slow_reply).toBe(0)
    expect(done.data.report!.suggestions.map((x) => x.kind)).not.toContain('struggles')
  })

  it('REVIEW_SUMMARY=model summarizes the counts, never what people wrote', async () => {
    const { t, ana, message, run, review } = await setup({ REVIEW_SUMMARY: 'model' })
    const q = await message(ana.id, 'thr_1', 0, 'Can you book a table at the vegan place?')
    await run(q.id, ana.id, 0, { doneS: 60, outcome: 'unanswered' })
    const done = await review()
    expect(done.data.report!.summary).toBe('People waited on Bo this week.')
    const sent = JSON.stringify(t.model.calls.at(-1))
    expect(sent).toContain('1 request got no reply')
    expect(sent).not.toContain('vegan place')
  })

  it('keeps the worst five of a kind', async () => {
    const { ana, message, run, review } = await setup()
    for (let i = 0; i < 7; i++) {
      const q = await message(ana.id, `thr_${i}`, i, `question ${i}`)
      await run(q.id, ana.id, i, { doneS: (i + 1) * 60, outcome: 'unanswered' })
    }
    const st = (await review()).data.report!.signals.struggles!
    expect(st.counts.no_reply).toBe(7)
    expect(st.items.map((x) => x.quote)).toEqual(['question 6', 'question 5', 'question 4', 'question 3', 'question 2'])
  })
})

describe('struggle heuristics', () => {
  it('knows a nudge from a new message', () => {
    for (const t of ['?', '??', 'any update?', 'Any updates', 'ping', 'hello?', 'ima li šta novo?', 'Halo?', 'status?'])
      expect(isNudge(t), t).toBe(true)
    for (const t of ['ping me when it is done', 'any update on the menu would help, thanks', 'what time?', ''])
      expect(isNudge(t), t).toBe(false)
  })

  it('finds corrections and admissions as whole words, in several languages', () => {
    for (const t of [
      "That's wrong",
      'the dessert is missing',
      'nije tačno',
      'Fali ti jedan red',
      'pogrešno si izračunao',
      'das ist falsch',
    ])
      expect(isCorrection(t), t).toBe(true)
    for (const t of ['wrongly named file? no', 'fališ nam', 'all good, thanks', 'a missingness test'])
      expect(isCorrection(t), t).toBe(false)
    for (const t of ["You're right, it was missing.", 'U pravu si, fali.', 'Good catch!']) expect(isAdmission(t), t).toBe(true)
    expect(isAdmission('Right, here is the list.')).toBe(false)
  })

  it('tells the same request from a different one', () => {
    expect(sameRequest('Can you book a table for four?', 'can you book a table for four please')).toBe(true)
    expect(sameRequest('Can you book a table for four?', 'What is on the menu today?')).toBe(false)
    expect(sameRequest('ok', 'OK')).toBe(true)
    expect(sameRequest('', '')).toBe(false)
  })

  it('says waits and counts in words', () => {
    expect([waitText(40), waitText(42 * 60), waitText(185 * 60), waitText(3 * 86400)]).toEqual([
      '40 s',
      '42 min',
      '3 h 5 min',
      '3 days',
    ])
    expect(strugglesLine(undefined)).toBeNull()
    expect(
      strugglesLine({
        counts: { no_reply: 1, slow_reply: 0, repeated: 0, correction: 3, missing_access: 0, waiting: 0 },
        items: [],
      }),
    ).toBe('1 request got no reply, 3 corrections')
  })
})
