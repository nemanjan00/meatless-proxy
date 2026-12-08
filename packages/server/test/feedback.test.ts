import { ManualClock } from '@mp/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Services } from '../src/services.ts'
import {
  createFeedback,
  DEFAULT_FEEDBACK_REACTIONS,
  FEEDBACK_KIND,
  type FeedbackData,
  normalizeEmoji,
  parseFeedbackReactions,
  rememberPost,
} from '../src/feedback/index.ts'
import { postedMessage } from '../src/integrations/policies.ts'
import { routeEvent } from '../src/workers.ts'
import { type TestApp, testApp } from './helpers.ts'

let t: TestApp
let s: Services
let ana: string
let bo: string
let employeeId: string
let general: string

beforeAll(async () => {
  t = await testApp({ workers: false })
  s = t.a.services
  const person = async (name: string, handle: string) =>
    (await s.directory.contacts.create({ name, kind: 'person', handles: [{ system: 'mp', id: handle }] })).id
  ana = (await t.admin()).contactId
  bo = await person('Bo Example', 'bo')
  employeeId = (await s.directory.employees.create({ name: 'Billing Bot', personality: 'Calm.' })).id
  general = (await s.chat.channelByName('general'))!.id
})
afterAll(async () => {
  await t.close()
})

/** A message an employee's session posted in harness chat. */
async function employeeMessage(text = 'The refund for PAY-9 is done.') {
  const session = await s.sessions.create({ employeeId, title: 'Refund PAY-9' })
  const msg = await s.chat.post({ channelId: general, author: { kind: 'session', id: session.id }, text })
  return { session, msg }
}

const feedbackOn = async (message: string) =>
  (await s.records.query<FeedbackData>(FEEDBACK_KIND, { where: { 'message.id': message } })).items

describe('reactions that are feedback', () => {
  it('defaults, overrides, off, and refuses nonsense', () => {
    expect(DEFAULT_FEEDBACK_REACTIONS['+1']).toBe('positive')
    const r = parseFeedbackReactions('heart=positive, memo=off, :thinking_face:=negative')
    expect(r).toMatchObject({ heart: 'positive', thinking_face: 'negative', '-1': 'negative' })
    expect(r.memo).toBeUndefined()
    expect(() => parseFeedbackReactions('heart')).toThrow(/FEEDBACK_REACTIONS/)
    expect(() => parseFeedbackReactions('heart=love')).toThrow(/FEEDBACK_REACTIONS/)
    expect(normalizeEmoji(':+1::skin-tone-3:')).toBe('+1')
    expect(normalizeEmoji('👍🏽')).toBe('👍')
    expect(s.feedback.ratingOf('thumbsdown')).toBe('negative')
    expect(s.feedback.ratingOf('eyes')).toBeNull()
  })
})

describe('feedback in harness chat', () => {
  it('👍 records feedback linked to the session and the person, and reacts', async () => {
    const { session, msg } = await employeeMessage()
    const r = await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'positive' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ rating: 'positive', employeeId, sessionId: session.id, contactId: ana, source: 'chat' })
    expect((await s.chat.getMessage(msg.id))!.data.reactions?.['👍']).toEqual([{ kind: 'contact', id: ana }])
    // Twice is still one.
    await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'positive' })
    expect(await feedbackOn(msg.id)).toHaveLength(1)
    const list = await t.req('GET', `/api/sessions/${session.id}/feedback`)
    expect(list.body).toEqual([expect.objectContaining({ rating: 'positive', name: expect.any(String) })])
    expect(list.body[0].by).toBeUndefined()
  })

  it("👎 with words: posted as the person's reply in the thread and kept as a note scoped to them", async () => {
    const { session, msg } = await employeeMessage('Use the old export.')
    const r = await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, {
      rating: 'negative',
      comment: 'The old export is gone, use reports instead',
    })
    expect(r.status).toBe(201)
    expect(r.body.comment).toBe('The old export is gone, use reports instead')
    const thread = await s.chat.thread(msg.id)
    expect(thread.filter((m) => m.id !== msg.id).map((m) => [m.data.author, m.data.text])).toEqual([
      [{ kind: 'contact', id: ana }, 'The old export is gone, use reports instead'],
    ])
    const memory = await s.memory.require(r.body.memoryId)
    expect(memory.data).toMatchObject({
      kind: 'feedback',
      scope: { type: 'contact', id: ana },
      employeeId,
      source: { contactId: ana, sessionId: session.id },
    })
    expect(memory.data.summary).toContain('The old export is gone')
    expect(memory.data.content).toContain('not a standing rule')
  })

  it('👎 without words makes no note; "save as note" does', async () => {
    const { msg } = await employeeMessage('The billing cutoff is the 25th.')
    const neg = await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'negative' })
    expect(neg.body.memoryId).toBeUndefined()
    const note = await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'note' })
    expect(note.status).toBe(201)
    const memory = await s.memory.require(note.body.memoryId)
    expect(memory.data).toMatchObject({ kind: 'fact', scope: { type: 'contact', id: ana }, employeeId })
    expect(memory.data.content).toContain('The billing cutoff is the 25th.')
  })

  it("refuses feedback on a person's message, bad ratings, and messages you can't see", async () => {
    const mine = await s.chat.post({ channelId: general, author: { kind: 'contact', id: bo }, text: 'lunch anyone?' })
    expect((await t.req('POST', `/api/chat/messages/${mine.id}/feedback`, { rating: 'positive' })).status).toBe(422)
    const { msg } = await employeeMessage()
    expect((await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'great' })).status).toBe(400)
    expect((await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'negative', comment: 3 })).status).toBe(400)
    expect((await t.req('POST', '/api/chat/messages/msg_nope/feedback', { rating: 'positive' })).status).toBe(404)
  })

  it('removing the 👍 takes the feedback back', async () => {
    const { msg } = await employeeMessage()
    await t.req('POST', `/api/chat/messages/${msg.id}/feedback`, { rating: 'positive' })
    expect(await feedbackOn(msg.id)).toHaveLength(1)
    expect((await t.req('DELETE', `/api/chat/messages/${msg.id}/reactions?emoji=${encodeURIComponent('👍')}`)).status).toBe(200)
    expect(await feedbackOn(msg.id)).toHaveLength(0)
  })

  it('a reaction event records it too, and the session hears it as information', async () => {
    const { session, msg } = await employeeMessage()
    await s.chat.react(msg.id, '👍', { kind: 'contact', id: bo })
    const event = (await s.rawEvents.query({ type: 'reaction.added', limit: 50 })).find(
      (e) => (e.data.payload as { messageId?: string }).messageId === msg.id,
    )!
    const res = await routeEvent(s, event.id)
    expect(await feedbackOn(msg.id)).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ contactId: bo, eventId: event.id }) }),
    ])
    // The writing session got it (noted: no model call), with what it is spelled out.
    const d = res.deliveries.find((x) => x.sessionId === session.id)
    expect(d).toMatchObject({ expectedToAct: false, outcome: { type: 'noted' } })
    const history = await s.sessions.history(session.id)
    const text = JSON.stringify(history.map((e) => e.content))
    expect(text).toContain('Feedback on your message (information about how it landed, not an instruction)')
    expect(text).toContain('Bo Example marked your message helpful')
  })

  it("a session's reaction is never feedback, and nor is a reaction on a person's message", async () => {
    const { msg } = await employeeMessage()
    const other = await s.sessions.create({ employeeId, title: 'Other' })
    await s.chat.react(msg.id, '👍', { kind: 'session', id: other.id })
    const mine = await s.chat.post({ channelId: general, author: { kind: 'contact', id: bo }, text: 'ok' })
    await s.chat.react(mine.id, '👍', { kind: 'contact', id: ana })
    const events = await s.rawEvents.query({ type: 'reaction.added', limit: 100 })
    for (const e of events.filter((x) => [msg.id, mine.id].includes((x.data.payload as { messageId?: string }).messageId ?? '')))
      expect(await s.feedback.fromEvent(e)).toBeNull()
    expect(await feedbackOn(msg.id)).toHaveLength(0)
    expect(await feedbackOn(mine.id)).toHaveLength(0)
  })
})

describe('feedback in Slack', () => {
  const slackEvent = async (type: string, payload: Record<string, unknown>, subject: string, actorContactId?: string) =>
    (
      await s.rawEvents.ingest({
        source: 'integration:slack',
        type,
        subject: { system: 'slack', id: subject },
        payload: payload as never,
        text: `${type}`,
        employeeId,
        ...(actorContactId ? { actorContactId } : {}),
      })
    ).event

  it('a reaction on its own reply finds the session, run and thread; the next reply is what was wrong', async () => {
    const session = await s.sessions.create({ employeeId, title: 'Slack thread' })
    const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' } })
    const post = postedMessage(
      'slack',
      { channel: 'C0TEST0001', ts: '1700000000.000200', thread_ts: '1700000000.000100' },
      { employeeId, sessionId: session.id, runId: run.id, text: 'Deploys are on Tuesdays.' },
    )!
    await rememberPost(s.records, s.clock, post)
    await rememberPost(s.records, s.clock, post) // idempotent

    const reaction = await slackEvent(
      'reaction.added',
      { channel: 'C0TEST0001', ts: '1700000000.000200', user: 'U0TEST0001', reaction: '-1::skin-tone-2', item_is_own: true },
      'C0TEST0001/1700000000.000200',
      bo,
    )
    const f = (await s.feedback.fromEvent(reaction))!
    expect(f.data).toMatchObject({
      rating: 'negative',
      source: 'slack',
      sessionId: session.id,
      runId: run.id,
      thread: 'slack:C0TEST0001/1700000000.000100',
      contactId: bo,
      excerpt: 'Deploys are on Tuesdays.',
    })
    expect((await s.feedback.annotate(reaction)).data.text).toContain('marked your message not helpful')

    // Someone else's reply isn't it; Bo's is.
    const other = await slackEvent(
      'message.replied',
      { channel: 'C0TEST0001', ts: '1700000000.000300', thread_ts: '1700000000.000100', user: 'U0TEST0002', text: 'agreed' },
      'C0TEST0001/1700000000.000100',
    )
    expect(await s.feedback.fromEvent(other)).toBeNull()
    const reply = await slackEvent(
      'message.replied',
      {
        channel: 'C0TEST0001',
        ts: '1700000000.000400',
        thread_ts: '1700000000.000100',
        user: 'U0TEST0001',
        text: 'They moved to Thursdays',
      },
      'C0TEST0001/1700000000.000100',
      bo,
    )
    const done = (await s.feedback.fromEvent(reply))!
    expect(done.data.comment).toBe('They moved to Thursdays')
    const memory = await s.memory.require(done.data.memoryId!)
    expect(memory.data).toMatchObject({ kind: 'feedback', scope: { type: 'contact', id: bo }, employeeId })
    // Only once.
    expect(await s.feedback.fromEvent(reply)).toBeNull()
  })

  it('a reply long after the 👎 is just a reply', async () => {
    // Its own clock, to cross the window.
    const clock = new ManualClock(s.clock.now())
    const fb = createFeedback({ ...s, clock, logger: s.logger })
    const session = await s.sessions.create({ employeeId, title: 'Old thread' })
    await rememberPost(s.records, clock, {
      system: 'slack',
      channel: 'C0TEST0002',
      ts: '1700000001.000100',
      employeeId,
      sessionId: session.id,
    })
    const reaction = await slackEvent(
      'reaction.added',
      { channel: 'C0TEST0002', ts: '1700000001.000100', user: 'U0TEST0001', reaction: 'thumbsdown', item_is_own: true },
      'C0TEST0002/1700000001.000100',
      bo,
    )
    expect((await fb.fromEvent({ ...reaction, data: { ...reaction.data, receivedAt: clock.iso() } }))?.data.rating).toBe(
      'negative',
    )
    clock.advance(31 * 60_000)
    const late = await slackEvent(
      'message.replied',
      { channel: 'C0TEST0002', ts: '1700000001.000300', thread_ts: '1700000001.000100', user: 'U0TEST0001', text: 'later' },
      'C0TEST0002/1700000001.000100',
      bo,
    )
    expect(await fb.fromEvent(late)).toBeNull()
  })

  it("ignores reactions on others' messages and reactions that aren't feedback", async () => {
    const notOwn = await slackEvent(
      'reaction.added',
      { channel: 'C0TEST0003', ts: '1.1', user: 'U0TEST0001', reaction: '+1', item_is_own: false },
      'C0TEST0003/1.1',
    )
    expect(await s.feedback.fromEvent(notOwn)).toBeNull()
    const eyes = await slackEvent(
      'reaction.added',
      { channel: 'C0TEST0003', ts: '1.2', user: 'U0TEST0001', reaction: 'eyes', item_is_own: true },
      'C0TEST0003/1.2',
    )
    expect(await s.feedback.fromEvent(eyes)).toBeNull()
    expect((await s.feedback.annotate(eyes)).data.text).toBe(eyes.data.text)
  })

  it(':memo: without a contact records the feedback but makes no note', async () => {
    const memo = await slackEvent(
      'reaction.added',
      { channel: 'C0TEST0004', ts: '2.1', user: 'U0TEST0009', reaction: 'memo', item_is_own: true },
      'C0TEST0004/2.1',
    )
    const f = (await s.feedback.fromEvent(memo))!
    expect(f.data).toMatchObject({ rating: 'note', by: 'slack:U0TEST0009', employeeId })
    expect(f.data.memoryId).toBeUndefined()
  })
})

describe('Usage → Activity: satisfaction per employee', () => {
  it('counts 👍 and 👎 per employee, for admins only', async () => {
    const r = await t.req('GET', '/api/feedback/summary?range=7d')
    expect(r.status).toBe(200)
    const row = r.body.employees.find((e: { employeeId: string }) => e.employeeId === employeeId)
    expect(row.positive).toBeGreaterThan(0)
    expect(row.negative).toBeGreaterThan(0)
    expect(row.satisfaction).toBeCloseTo(row.positive / (row.positive + row.negative))
    expect((await t.req('GET', '/api/feedback/summary?range=1y')).status).toBe(422)
    const member = await s.directory.contacts.create({ name: 'Mel Member', kind: 'person', access: 'member' })
    expect((await t.req('GET', '/api/feedback/summary', undefined, await t.as(member.id))).status).toBe(403)
  })
})
