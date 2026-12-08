import type { Json } from '@mp/core'
import { afterRun, afterToolCall, beforeModelCall } from '@mp/runner'
import { describe, expect, it } from 'vitest'
import { finishedResponse, markReplied, registerPolicies, responseStart } from '../src/index.ts'
import { type Stack, stack } from './helpers.ts'

/** A run started by a message, like the router starts one; `actor` sent it. */
async function asked(t: Stack, opts: { actor?: string; source?: string; payload?: Json; at?: number } = {}) {
  const channel =
    (await t.chat.channelByName('lunch')) ??
    (await t.chat.createChannel({ name: 'lunch', createdBy: { kind: 'contact', id: t.ana.id } }))
  const session = await t.newSession('Lunch')
  const msg = await t.chat.post({ channelId: channel.id, author: { kind: 'contact', id: t.ana.id }, text: 'lunch anyone?' })
  const { event } = await t.events.ingest({
    source: opts.source ?? 'chat',
    type: 'message.posted',
    dedupeKey: `m-${Math.random()}`,
    ...(opts.actor !== '' ? { actorContactId: opts.actor ?? t.ana.id } : {}),
    text: 'lunch anyone?',
    payload: opts.payload ?? { channelId: channel.id, messageId: msg.id, threadId: null, text: 'lunch anyone?' },
  })
  const created = await t.sessions.createRun({
    sessionId: session.id,
    cause: { type: 'event', eventId: event.id, source: event.data.source },
    requesterId: t.ana.id,
    input: [
      {
        kind: 'event',
        content: { eventId: event.id, source: 'chat', type: 'message.posted', text: 'lunch anyone?', expectedToAct: true },
      },
    ],
  })
  const run = await t.sessions.transition(created.id, 'queued', 'running')
  return { run, event, channel }
}

const sessionOf = async (t: Stack, runId: string) => t.sessions.require((await t.sessions.requireRun(runId)).data.sessionId)

const step = async (t: Stack, runId: string) =>
  t.hooks.decide(beforeModelCall, {
    run: await t.sessions.requireRun(runId),
    session: await sessionOf(t, runId),
    messages: [],
    step: 0,
  } as never)

const tool = async (t: Stack, runId: string, name: string, isError = false) => {
  await t.recordCall(runId, name, { ok: !isError }, isError)
  return t.hooks.transform(afterToolCall, {
    run: await t.sessions.requireRun(runId),
    session: await sessionOf(t, runId),
    tool: { name },
    result: { output: { ok: !isError }, isError },
  } as never)
}

const end = async (t: Stack, runId: string, status: 'completed' | 'failed', output?: string) => {
  const result = { status, ...(output !== undefined ? { output } : {}) }
  const run = await t.sessions.transition(runId, 'running', status, { result, endedAt: t.clock.iso() })
  await t.hooks.decide(afterRun, { run, session: await sessionOf(t, runId), result })
  return (await t.sessions.requireRun(runId)).data.response
}

describe('response times', () => {
  it('records the first reply that reached the person and the end, in seconds from the message', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const { run, channel } = await asked(t)
    t.clock.advance(5_000)
    await step(t, run.id)
    t.clock.advance(85_000)
    await tool(t, run.id, 'chat.read')
    expect((await t.sessions.requireRun(run.id)).data.response?.firstReplyAt).toBeUndefined()
    // A failed reply reached nobody.
    await tool(t, run.id, 'chat.reply', true)
    expect((await t.sessions.requireRun(run.id)).data.response?.firstReplyAt).toBeUndefined()
    await tool(t, run.id, 'chat.reply')
    t.clock.advance(30_000)
    await tool(t, run.id, 'mcp.slack.reply')
    t.clock.advance(30_000)
    const r = await end(t, run.id, 'completed', 'Done.')
    expect(r).toMatchObject({
      personId: t.ana.id,
      channel: channel.id,
      channelName: '#lunch',
      firstReplyS: 90,
      doneS: 150,
      outcome: 'replied',
    })
  })

  it('counts the final answer the harness posts for the run as its reply', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const { run } = await asked(t)
    await step(t, run.id)
    t.clock.advance(40_000)
    const r = await end(t, run.id, 'completed', 'Lunch is at noon.')
    expect(r).toMatchObject({ firstReplyS: 40, doneS: 40, outcome: 'replied' })
  })

  it('tells unanswered from declined (NO_REPLY) and handed off', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const a = await asked(t)
    await step(t, a.run.id)
    t.clock.advance(60_000)
    expect(await end(t, a.run.id, 'failed')).toMatchObject({ outcome: 'unanswered', doneS: 60 })
    expect((await t.sessions.requireRun(a.run.id)).data.response?.firstReplyS).toBeUndefined()

    const b = await asked(t)
    await step(t, b.run.id)
    expect(await end(t, b.run.id, 'completed', 'NO_REPLY: only a thanks')).toMatchObject({ outcome: 'declined' })

    const c = await asked(t)
    await step(t, c.run.id)
    await tool(t, c.run.id, 'sessions.create')
    expect(await end(t, c.run.id, 'completed', 'NO_REPLY')).toMatchObject({ outcome: 'handed_off' })
  })

  it('keeps nothing for runs no person asked for: an AI contact, a schedule, no event', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const bot = await t.directory.contacts.create({ name: 'Helper', kind: 'ai' })
    const fromAi = await asked(t, { actor: bot.id })
    const scheduled = await asked(t, { source: 'schedule', payload: {} })
    const anonymous = await asked(t, { actor: '' })
    for (const { run } of [fromAi, scheduled, anonymous]) {
      await step(t, run.id)
      await tool(t, run.id, 'chat.reply')
      expect(await end(t, run.id, 'failed')).toBeUndefined()
    }
    // The manual run of the stack has no event.
    await step(t, t.run.id)
    expect((await t.sessions.requireRun(t.run.id)).data.response).toBeUndefined()
    expect(await responseStart(t.deps, { data: { cause: { type: 'event', eventId: 'evt_gone' } } } as never)).toBeNull()
  })

  it('keeps the first reply when replies race, and records the end only once', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const { run } = await asked(t)
    await step(t, run.id)
    t.clock.advance(10_000)
    await Promise.all([markReplied(t.deps, run.id), markReplied(t.deps, run.id), tool(t, run.id, 'chat.react')])
    t.clock.advance(10_000)
    await markReplied(t.deps, run.id)
    const first = await end(t, run.id, 'failed')
    expect(first).toMatchObject({ firstReplyS: 10, doneS: 20, outcome: 'replied' })
    // afterRun again (a retried hook) changes nothing.
    t.clock.advance(10_000)
    await t.hooks.decide(afterRun, {
      run: await t.sessions.requireRun(run.id),
      session: await sessionOf(t, run.id),
      result: { status: 'failed' },
    })
    expect((await t.sessions.requireRun(run.id)).data.response).toEqual(first)
  })

  it('reads Slack and Telegram channels from the event, and a DM as DM', async () => {
    const t = await stack()
    const run = (payload: Json) =>
      t.events
        .ingest({
          source: 'integration:slack',
          type: 'message.posted',
          actorContactId: t.ana.id,
          payload,
          dedupeKey: JSON.stringify(payload),
        })
        .then(({ event }) => responseStart(t.deps, { data: { cause: { type: 'event', eventId: event.id } } } as never))
    expect(await run({ channel: 'C0TEST01', channel_name: 'lunch' })).toMatchObject({
      channel: 'C0TEST01',
      channelName: '#lunch',
    })
    expect(await run({ channel: 'D0TEST01', channel_type: 'im' })).toMatchObject({ channel: 'D0TEST01', channelName: 'DM' })
    expect(await run({ chat_id: -100123, chat_title: 'Lunch group' })).toMatchObject({
      channel: '-100123',
      channelName: 'Lunch group',
    })
    expect(await run({ text: 'no channel' })).not.toHaveProperty('channel')
  })

  it('a reply it could not record is tried again on the next one, and logged', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps)
    const { run } = await asked(t)
    await step(t, run.id)
    const update = t.sessions.updateRun
    t.sessions.updateRun = async () => {
      throw new Error('store down')
    }
    t.clock.advance(10_000)
    await tool(t, run.id, 'chat.reply')
    t.sessions.updateRun = update
    expect(t.logger.lines.some((e) => e.msg.includes('could not record the reply'))).toBe(true)
    t.clock.advance(10_000)
    await tool(t, run.id, 'chat.reply')
    expect((await t.sessions.requireRun(run.id)).data.response?.firstReplyS).toBe(20)
  })

  it('can be turned off', async () => {
    const t = await stack()
    registerPolicies(t.hooks, t.deps, { responseTimes: false })
    const { run } = await asked(t)
    await step(t, run.id)
    await tool(t, run.id, 'chat.reply')
    expect(await end(t, run.id, 'completed', 'Done.')).toBeUndefined()
  })

  it('a run that replied ends as replied, whatever else it did', () => {
    const r = { askedAt: '2026-09-29T09:00:00.000Z', personId: 'con_ana' }
    expect(finishedResponse(r, Date.parse('2026-09-29T09:05:00.000Z'), 'unanswered')).toEqual({
      ...r,
      doneS: 300,
      outcome: 'unanswered',
    })
    const replied = { ...r, firstReplyAt: '2026-09-29T09:01:00.000Z', firstReplyS: 60 }
    expect(finishedResponse(replied, Date.parse('2026-09-29T09:05:00.000Z'), 'unanswered').outcome).toBe('replied')
  })
})
