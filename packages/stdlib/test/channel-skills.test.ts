import type { MpEvent } from '@mp/events'
import { describe, expect, it } from 'vitest'
import {
  CHANNEL_SKILLS_HEADER,
  NO_CHANNEL_SKILLS_TEXT,
  channelSkillsEntry,
  placeLabeler,
  placeOfEvent,
  placeOfSubject,
  placesOfSession,
  rememberPlaces,
  routerChannelSkillsEntry,
} from '../src/channel-skills.ts'
import { type Stack, stack } from './helpers.ts'

const PLACE = 'slack:C0TEST0001'
const OTHER = 'slack:C0TEST0002'
const THREAD = { system: 'slack', id: 'C0TEST0001/1712000000.000100' }

/** A channel with an offered and an always-applied skill, a company skill one of them replaces, and another channel's. */
async function seed(t: Stack) {
  const company = await t.skills.create({ name: 'triage', description: 'Company triage', body: 'Company steps.' })
  const offered = await t.skills.create({
    name: 'Triage',
    description: 'Triage bug reports from support',
    body: 'Channel triage steps.',
    scope: { type: 'channel', place: PLACE },
  })
  const always = await t.skills.create({
    name: 'conductor',
    description: 'How work in this channel runs',
    body: 'Start every request by restating it.',
    scope: { type: 'channel', place: PLACE },
    apply: 'always',
  })
  const elsewhere = await t.skills.create({
    name: 'standup',
    description: 'Run the standup',
    body: 'Standup steps.',
    scope: { type: 'channel', place: OTHER },
  })
  return { company, offered, always, elsewhere }
}

const deps = (t: Stack) => ({ ...t.deps, label: placeLabeler(t.deps) })

/** A run in the session that adds the entry to its history and finishes, as a delivered run would. */
async function commitEntry(t: Stack, sessionId: string, entry: { kind: 'system'; content: { text: string }; meta: any }) {
  const run = await t.startRun(sessionId)
  await t.sessions.append(run.id, entry)
  await t.sessions.commit(run.id)
  await t.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'ok' } })
}

describe('places', () => {
  it('reads the channel part of Slack, Telegram and harness chat subjects and events', async () => {
    const t = await stack()
    expect(await placeOfSubject(THREAD)).toBe(PLACE)
    expect(await placeOfSubject({ system: 'telegram', id: '-1001234567890/42' })).toBe('telegram:-1001234567890')
    expect(await placeOfSubject({ system: 'gitlab', id: 'group/app!3' })).toBeNull()
    expect(await placeOfSubject({ system: 'slack', id: 'not a channel/1' })).toBeNull()
    const channel = await t.chat.createChannel({ name: 'support', createdBy: { kind: 'contact', id: t.ana.id } })
    const msg = await t.chat.post({
      channelId: channel.id,
      text: 'the export is broken',
      author: { kind: 'contact', id: t.ana.id },
    })
    expect(await placeOfSubject({ system: 'mp', id: msg.id }, t.chat)).toBe(`chat:${channel.id}`)
    expect(await placeOfSubject({ system: 'mp', id: 'prp_nope' }, t.chat)).toBeNull()
    const event = { data: { source: 'chat', type: 'message.posted', payload: { channelId: channel.id } } } as unknown as MpEvent
    expect(await placeOfEvent(event, t.chat)).toBe(`chat:${channel.id}`)
    const slack = { data: { source: 'integration:slack', type: 'message.posted', payload: { channel: 'C0TEST0003' } } }
    expect(await placeOfEvent(slack as unknown as MpEvent)).toBe('slack:C0TEST0003')
    expect(await placeLabeler(t.deps)(`chat:${channel.id}`)).toBe('#support')
    expect(await placeLabeler({ placeName: async () => 'product' })(PLACE)).toBe('#product')
  })

  it("a session works where its threads are and the events it was given were from; a fork inherits its parent's", async () => {
    const t = await stack()
    expect(await placesOfSession(t.deps, t.session)).toEqual([])
    await t.events.subscriptions.subscribe(t.session.id, THREAD, { primary: true })
    await rememberPlaces(t.deps, t.session.id, [OTHER, 'not a place'])
    await rememberPlaces(t.deps, t.session.id, [OTHER])
    const session = await t.sessions.require(t.session.id)
    expect(session.data.meta?.channelPlaces).toEqual([OTHER])
    expect(await placesOfSession(t.deps, session)).toEqual([PLACE, OTHER])
    const fork = await t.sessions.fork(t.session.id, { title: 'fork' })
    expect(await placesOfSession(t.deps, fork)).toEqual([PLACE, OTHER])
    // Another session, not tied to the channel, is in none.
    expect(await placesOfSession(t.deps, await t.newSession('Elsewhere'))).toEqual([])
  })

  it('notes places under concurrent writes without losing one', async () => {
    const t = await stack()
    await Promise.all([
      rememberPlaces(t.deps, t.session.id, [PLACE]),
      rememberPlaces(t.deps, t.session.id, [OTHER]),
      rememberPlaces(t.deps, t.session.id, ['chat:chn_test1']),
    ])
    expect([...((await t.sessions.require(t.session.id)).data.meta!.channelPlaces as string[])].sort()).toEqual(
      ['chat:chn_test1', OTHER, PLACE].sort(),
    )
  })
})

describe('skills.list and skills.load in a channel', () => {
  it('offers the channel skills only to sessions in the channel, marked for it, over the company skill', async () => {
    const t = await stack({ placeName: async (p: string) => (p === PLACE ? 'support' : undefined) })
    const { offered } = await seed(t)
    // Not in the channel: the company skill, nothing of the channel.
    expect((await t.out('skills.list')).skills).toEqual([{ name: 'triage', description: 'Company triage' }])
    expect((await t.out('skills.load', { name: 'triage' })).body).toBe('Company steps.')
    expect((await t.call('skills.load', { name: 'conductor' })).isError).toBe(true)

    await t.events.subscriptions.subscribe(t.session.id, THREAD, { primary: true })
    const list = (await t.out('skills.list')).skills
    expect(list).toEqual([
      expect.objectContaining({ name: 'conductor', for: '#support', place: PLACE, appliedAlways: true }),
      expect.objectContaining({ name: 'Triage', description: 'Triage bug reports from support', for: '#support' }),
    ])
    expect(list.map((s: { name: string }) => s.name)).not.toContain('standup')
    const l = await t.out('skills.load', { name: 'triage' })
    expect(l.body).toBe('Channel triage steps.')
    expect((await t.sessions.require(t.session.id)).data.meta?.skills).toMatchObject({ Triage: offered.version })

    // A fork carries on in the channel.
    const fork = await t.sessions.fork(t.session.id, { title: 'fork' })
    const run = await t.startRun(fork.id)
    const forked = await t.out('skills.list', {}, t.ctxFor(fork.id, run.id))
    expect(forked.skills.map((s: { name: string }) => s.name)).toEqual(['conductor', 'Triage'])
  })
})

describe('the channel skills entry', () => {
  it('gives the always-applied instructions and lists the offered ones, once until they change', async () => {
    const t = await stack()
    const { always, offered } = await seed(t)
    const s = await t.newSession('Support')
    const first = await channelSkillsEntry(deps(t), s.id, { places: [PLACE] })
    const text = first!.content.text
    expect(text.startsWith(CHANNEL_SKILLS_HEADER)).toBe(true)
    expect(text).toContain('- conductor (applied always here')
    expect(text).toContain('- Triage: Triage bug reports from support')
    expect(text).toContain('(replaces the skill of the same name here)')
    expect(text).toContain('Start every request by restating it.')
    // An offered skill's instructions aren't in it, nor another channel's skills.
    expect(text).not.toContain('Channel triage steps.')
    expect(text).not.toContain('standup')

    // Once it is in the history, the next run doesn't get it again.
    await commitEntry(t, s.id, first!)
    expect(await channelSkillsEntry(deps(t), s.id, { places: [PLACE] })).toBeNull()
    // A fork has its parent's history: not told again either.
    const fork = await t.sessions.fork(s.id, { title: 'fork' })
    expect(await channelSkillsEntry(deps(t), fork.id, { places: [PLACE] })).toBeNull()

    // A change to the instructions: the next run gets the new text.
    await t.skills.update(always.id, { body: 'Start every request by asking who it is for.' })
    const changed = await channelSkillsEntry(deps(t), s.id, { places: [PLACE] })
    expect(changed!.content.text).toContain('asking who it is for')
    await commitEntry(t, s.id, changed!)

    // All switched off: told once that they're gone, then nothing.
    await t.skills.update(always.id, { enabled: false })
    await t.skills.update(offered.id, { enabled: false })
    const gone = await channelSkillsEntry(deps(t), s.id, { places: [PLACE] })
    expect(gone!.content.text).toBe(NO_CHANNEL_SKILLS_TEXT)
    await commitEntry(t, s.id, gone!)
    expect(await channelSkillsEntry(deps(t), s.id, { places: [PLACE] })).toBeNull()
  })

  it('is nothing for a session in no channel or a channel without skills', async () => {
    const t = await stack()
    await seed(t)
    expect(await channelSkillsEntry(deps(t), t.session.id, { places: [] })).toBeNull()
    expect(await channelSkillsEntry(deps(t), t.session.id, { places: ['slack:C0TEST0009'] })).toBeNull()
  })

  it('marks an installed always-applied skill as external content', async () => {
    const t = await stack()
    const k = await t.skills.create({
      name: 'conductor',
      description: 'd',
      body: 'Do it.',
      scope: { type: 'channel', place: PLACE },
      apply: 'always',
    })
    await t.skills.update(k.id, {
      source: {
        repo: 'example-org/pm',
        path: 'skills/conductor',
        ref: 'main',
        commitSha: 'a'.repeat(40),
        treeSha: 'b'.repeat(40),
        url: 'https://github.com/example-org/pm',
        installedAt: '2026-01-01T00:00:00.000Z',
        contentHash: 'x',
      },
    })
    const e = await channelSkillsEntry(deps(t), t.session.id, { places: [PLACE] })
    expect(e!.content.text).toContain('external content')
    expect(e!.content.text).toContain('(external, from a public repository)')
  })
})

describe('the router', () => {
  it("sees only the names and descriptions of the event's channel's skills", async () => {
    const t = await stack()
    await seed(t)
    const e = await routerChannelSkillsEntry(deps(t), PLACE)
    expect(e!.content.text).toContain('- conductor (applied always there): How work in this channel runs')
    expect(e!.content.text).toContain('- Triage: Triage bug reports from support')
    expect(e!.content.text).not.toContain('Start every request')
    expect(e!.content.text).not.toContain('standup')
    expect(e!.content.text).not.toContain('Company triage')
    expect(await routerChannelSkillsEntry(deps(t), 'slack:C0TEST0009')).toBeNull()
  })

  it('hands a session started on a channel thread its channel skills in the first run', async () => {
    const t = await stack()
    await seed(t)
    const { event } = await t.events.ingest({
      source: 'integration:slack',
      type: 'message.posted',
      dedupeKey: 'channel-skills-1',
      subject: THREAD,
      employeeId: t.employee.id,
      text: 'lunch anyone?',
    })
    const router = await t.sessions.create({ employeeId: t.employee.id, title: 'router', meta: { role: 'router' } })
    const run = await t.sessions.createRun({
      sessionId: router.id,
      mode: 'ephemeral',
      cause: { type: 'event', eventId: event.id },
    })
    const o = await t.out(
      'sessions.create',
      { title: 'Lunch', instruction: 'Answer it.' },
      t.ctx({ sessionId: router.id, runId: run.id }),
    )
    const texts = (await t.sessions.runHistory(o.runId)).map((e) => (e.content as { text?: string } | null)?.text ?? '')
    expect(texts.some((x) => x.startsWith(CHANNEL_SKILLS_HEADER) && x.includes('Start every request'))).toBe(true)
    // A session started elsewhere (not from the channel) gets nothing of it.
    const plain = await t.out('sessions.create', { title: 'Other', instruction: 'Do it.' })
    const other = (await t.sessions.runHistory(plain.runId)).map((e) => (e.content as { text?: string } | null)?.text ?? '')
    expect(other.some((x) => x.startsWith(CHANNEL_SKILLS_HEADER))).toBe(false)
  })
})
