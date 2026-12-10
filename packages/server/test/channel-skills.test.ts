import { posix } from 'node:path'
import type * as Api from '@mp/api'
import { newId } from '@mp/core'
import type { MpEvent } from '@mp/events'
import type { InputEntry, RunInputPayload } from '@mp/router'
import { runInput } from '@mp/router'
import { type FakeSkillSource, fakeSkillSource } from '@mp/skills'
import { CHANNEL_SKILLS_HEADER, ROUTER_CHANNEL_SKILLS_HEADER } from '@mp/stdlib'
import type { ToolContext } from '@mp/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { reconcileSkillTree } from '../src/skill-tree.ts'
import { testApp, until, type TestApp } from './helpers.ts'

const md = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`

/** A pack like real ones: an orchestrator, two skills, and a templates folder they link to. */
const PACK = {
  'README.md': '# Product kit',
  'skills/conductor/SKILL.md': md(
    'conductor',
    'Runs product work in this channel',
    'Pick the right skill for each request. Specs follow [the template](../../templates/spec.md).',
  ),
  'skills/spec-writer/SKILL.md': md('spec-writer', 'Write a product spec', 'Fill in ../../templates/spec.md.'),
  'skills/interviews/SKILL.md': md('interviews', 'Plan customer interviews', 'Ask open questions.'),
  'templates/spec.md': '# Spec\n\n## Problem\n',
}

const PLACE = 'slack:C0TEST0001'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

async function setup() {
  const gh: FakeSkillSource = fakeSkillSource({ 'example-org/product-kit': PACK })
  const requests: string[][] = []
  const t = await testApp({
    env: { SKILL_SOURCES: 'example-org/product-kit' },
    script: (req) => {
      requests.push(req.messages.map((m) => m.content ?? ''))
      return 'Noted.'
    },
    overrides: { skillFetcher: gh },
  })
  apps.push(t)
  const s = t.a.services
  const employee = (await s.directory.employees.byHandle('meatless'))!
  const ana = await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', access: 'member' })
  const member = await t.as(ana.id, { access: 'member' })
  const newSession = async (title: string) =>
    s.sessions.create({
      employeeId: employee.id,
      title,
      toolset: s.tools.allowed(await s.toolListsFor(employee.id)).map((d) => d.name),
      entries: [{ kind: 'system', content: { text: 'You work here.' } }],
    })
  return { t, s, gh, employee, ana, member, requests, newSession }
}

/** A Slack message event in a channel thread, as the integration ingests it. */
async function slackEvent(s: TestApp['a']['services'], channel: string, ts = `${Date.now()}.000100`): Promise<MpEvent> {
  const { event } = await s.events.ingest({
    source: 'integration:slack',
    type: 'message.posted',
    dedupeKey: `slack:${channel}:${ts}:${newId('x')}`,
    subject: { system: 'slack', id: `${channel}/${ts}` },
    payload: { channel, ts, channel_name: 'product' },
    text: 'lunch anyone?',
  })
  return event
}

/** What the router's `runInput` hooks add for a delivery of `event` to `session`. */
async function inputFor(s: TestApp['a']['services'], event: MpEvent, sessionId: string): Promise<InputEntry[]> {
  const session = await s.sessions.require(sessionId)
  const payload: RunInputPayload = {
    event,
    delivery: { sessionId, reason: 'subscription', expectedToAct: true, trusted: true, fork: false, priority: 0 } as never,
    context: session,
    session,
    entries: [],
  }
  return (await s.hooks.transform(runInput, payload)).entries
}

const texts = (entries: { content: unknown }[]) => entries.map((e) => (e.content as { text?: string } | null)?.text ?? '')
const channelEntries = (entries: { content: unknown }[]) => texts(entries).filter((x) => x.startsWith(CHANNEL_SKILLS_HEADER))

describe('channel skills: the API', () => {
  it('creates a channel skill for a Slack or harness channel, validates the place, and shows the channel', async () => {
    const { t, s, member } = await setup()
    const support = await s.chat.createChannel({ name: 'support', createdBy: { kind: 'system', id: 'test' } as never })
    const bad = [
      { type: 'channel' },
      { type: 'channel', place: 'C0TEST0001' },
      { type: 'channel', place: 'slack:not an id' },
      { type: 'channel', place: 'discord:123' },
      { type: 'channel', place: 'chat:chn_nope' },
    ]
    for (const scope of bad)
      expect((await t.req('POST', '/api/skills', { name: 'x', description: 'd', body: 'b', scope }, member)).status).toBe(400)
    expect((await t.req('POST', '/api/skills', { name: 'x', description: 'd', body: 'b', apply: 'always' }, member)).status).toBe(
      400,
    )

    const always = {
      name: 'triage',
      description: 'Triage',
      body: 'Steps.',
      scope: { type: 'channel', place: `chat:${support.id}` },
      apply: 'always',
    }
    // Instructions for every piece of work in a channel: admins set those up, members write offered skills.
    expect((await t.req('POST', '/api/skills', always, member)).status).toBe(403)
    const created = await t.req<Api.SkillDetail>('POST', '/api/skills', always)
    expect(created.status).toBe(201)
    expect((await t.req('PATCH', `/api/skills/${created.body.skill.id}`, { body: 'Other steps.' }, member)).status).toBe(403)
    expect((await t.req('DELETE', `/api/skills/${created.body.skill.id}`, undefined, member)).status).toBe(403)
    expect(created.body.skill.data).toMatchObject({ scope: { type: 'channel', place: `chat:${support.id}` }, apply: 'always' })
    expect(created.body.channel).toMatchObject({ integration: 'chat', channel: support.id, name: 'support' })
    expect(created.body.path).toBe(`/skills/channels/chat/${support.id}/triage`)

    // Moved to the company: no longer applied always.
    const moved = await t.req<Api.SkillDetail>('PATCH', `/api/skills/${created.body.skill.id}`, { scope: { type: 'company' } })
    expect(moved.body.skill.data.apply).toBeUndefined()
    expect(moved.body.channel).toBeNull()
    expect((await t.req('PATCH', `/api/skills/${created.body.skill.id}`, { apply: 'always' }, member)).status).toBe(400)

    // The chooser knows the harness channel and the Slack channels seen in events, by name.
    await slackEvent(s, 'C0TEST0001')
    const channels = (await t.req<Api.SkillChannel[]>('GET', '/api/skill-channels', undefined, member)).body
    expect(channels).toEqual(
      expect.arrayContaining([
        { place: `chat:${support.id}`, integration: 'chat', channel: support.id, name: 'support' },
        { place: PLACE, integration: 'slack', channel: 'C0TEST0001', name: 'product' },
      ]),
    )
  })
})

describe('channel skills: a pack for one channel, end to end', () => {
  it('installs a pack for a channel with an entry skill; work there gets it, work elsewhere none', async () => {
    const { t, s, employee, newSession } = await setup()
    const inst = await t.req<Api.SkillDetail>('POST', '/api/skill-catalog/install', {
      ref: 'example-org/product-kit',
      pack: true,
      scope: { type: 'channel', place: PLACE },
      alwaysApply: 'conductor',
    })
    expect(inst.status).toBe(201)
    const all = await s.skills.list({ scope: { type: 'channel', place: PLACE } })
    expect(all.map((k) => [k.data.name, k.data.apply ?? 'offered']).sort()).toEqual([
      ['conductor', 'always'],
      ['interviews', 'offered'],
      ['spec-writer', 'offered'],
    ])
    expect(
      (
        await t.req('POST', '/api/skill-catalog/install', {
          ref: 'example-org/product-kit',
          pack: true,
          alwaysApply: 'conductor',
        })
      ).status,
    ).toBe(400)

    // The tree: under the channel, the pack's structure kept, so relative links resolve.
    await reconcileSkillTree(s)
    const conductor = all.find((k) => k.data.name === 'conductor')!
    const folder = (await s.skillTree.folderOf(conductor.id))!
    expect(folder).toBe('/skills/channels/slack/C0TEST0001/product-kit/skills/conductor')
    const fs = s.files.forEmployee(employee.id)
    expect((await fs.read(posix.join(folder, '../../templates/spec.md'))).content).toBe('# Spec\n\n## Problem\n')

    // A session following a thread in the channel: the entry skill's instructions, the others listed.
    const inChannel = await newSession('Product question')
    await s.events.subscriptions.subscribe(
      inChannel.id,
      { system: 'slack', id: 'C0TEST0001/1712000000.000100' },
      { primary: true },
    )
    const first = channelEntries(await inputFor(s, await slackEvent(s, 'C0TEST0001', '1712000000.000100'), inChannel.id))
    expect(first).toHaveLength(1)
    expect(first[0]).toContain('Pick the right skill for each request.')
    expect(first[0]).toContain('- spec-writer')
    expect(first[0]).toContain('- interviews')
    expect(first[0]).toContain(folder)
    expect(first[0]).toContain('external content')

    // Committed, it isn't repeated next run.
    const run = await s.sessions.createRun({
      sessionId: inChannel.id,
      cause: { type: 'manual' },
      input: [{ kind: 'system', content: { text: first[0]! }, meta: { channelSkillsEntry: [PLACE] } }],
    })
    await s.sessions.transition(run.id, 'queued', 'running')
    await s.sessions.commit(run.id)
    await s.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'ok' } })
    expect(channelEntries(await inputFor(s, await slackEvent(s, 'C0TEST0001', '1712000000.000100'), inChannel.id))).toEqual([])

    // A session given an event from the channel (no subscription) works there from then on: its tools see it too.
    const given = await newSession('Given one')
    expect(channelEntries(await inputFor(s, await slackEvent(s, 'C0TEST0001'), given.id))).toHaveLength(1)
    expect((await s.sessions.require(given.id)).data.meta?.channelPlaces).toEqual([PLACE])

    // A session in another channel, or in none, gets nothing of it.
    const elsewhere = await newSession('Elsewhere')
    expect(channelEntries(await inputFor(s, await slackEvent(s, 'C0TEST0002'), elsewhere.id))).toEqual([])
    const nowhere = await newSession('Nowhere')
    const { event: chatless } = await s.events.ingest({
      source: 'harness',
      type: 'note',
      dedupeKey: newId('x'),
      text: 'tick',
    })
    expect(channelEntries(await inputFor(s, chatless, nowhere.id))).toEqual([])

    // A router context sees the names of the event's channel's skills only, never the instructions.
    const router = await s.sessions.require(employee.data.routerSessionId!)
    const routed = texts(await inputFor(s, await slackEvent(s, 'C0TEST0001'), router.id)).filter((x) =>
      x.startsWith(ROUTER_CHANNEL_SKILLS_HEADER),
    )
    expect(routed).toHaveLength(1)
    expect(routed[0]).toContain('- conductor (applied always there)')
    expect(routed[0]).not.toContain('Pick the right skill')
    expect(
      texts(await inputFor(s, await slackEvent(s, 'C0TEST0002'), router.id)).filter((x) =>
        x.startsWith(ROUTER_CHANNEL_SKILLS_HEADER),
      ),
    ).toEqual([])
    // Nothing from the router's input stays in its history.
    expect(texts(await s.sessions.history(router.id)).some((x) => x.startsWith(ROUTER_CHANNEL_SKILLS_HEADER))).toBe(false)
  })

  it("puts the channel's skill names in the router's run for a harness channel request", async () => {
    const { t, s, employee, requests } = await setup()
    const ch = (await s.chat.channelByName('requests'))!
    await s.skills.create({
      name: 'request-intake',
      description: 'How requests here are taken',
      body: 'Secret sauce steps.',
      scope: { type: 'channel', place: `chat:${ch.id}` },
      apply: 'always',
    })
    const r = await t.req('POST', `/api/chat/channels/${ch.id}/messages`, { text: 'Can someone look at the export?' })
    expect(r.status).toBe(201)
    await until(async () => {
      await t.settle()
      return (await s.sessions.runs({ state: ['queued', 'running'] })).length === 0
    }, 'runs to finish')
    const runs = await s.sessions.runs({ sessionId: employee.data.routerSessionId! })
    const history = texts(await s.sessions.runHistory(runs.at(-1)!.id))
    const entry = history.find((x) => x.startsWith(ROUTER_CHANNEL_SKILLS_HEADER))
    expect(entry).toContain('#requests')
    expect(entry).toContain('- request-intake (applied always there): How requests here are taken')
    expect(entry).not.toContain('Secret sauce')
    expect(requests[0]!.some((m) => m.includes('request-intake'))).toBe(true)
  })
})

describe('channel skills: proposals', () => {
  it('an employee proposes a pack for a channel with its entry skill; approving installs it there', async () => {
    const { t, s, employee, ana } = await setup()
    const session = await s.sessions.create({
      employeeId: employee.id,
      title: 'Work',
      toolset: s.tools.allowed(await s.toolListsFor(employee.id)).map((d) => d.name),
      entries: [{ kind: 'system', content: { text: 'You work here.' } }],
    })
    await s.events.subscriptions.subscribe(session.id, { system: 'slack', id: 'C0TEST0001/1712000000.000100' }, { primary: true })
    const run = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' }, requesterId: ana.id })
    await s.sessions.transition(run.id, 'queued', 'running')
    const ctx = (): ToolContext => {
      const callId = newId('call')
      return {
        employeeId: employee.id,
        sessionId: session.id,
        runId: run.id,
        callId,
        idempotencyKey: `${run.id}:0:${callId}`,
        requesterId: ana.id,
        secrets: {},
        signal: new AbortController().signal,
        logger: s.logger,
        clock: s.clock,
        emit: () => {},
      }
    }
    const bad = await s.tools.execute(
      'skills.propose_install',
      { skill: 'example-org/product-kit', pack: true, channel: 'here', alwaysApply: 'nope', reason: 'x' },
      ctx(),
    )
    expect(bad.isError).toBe(true)
    expect(JSON.stringify(bad.output)).toContain('no skill nope')
    const proposed = await s.tools.execute(
      'skills.propose_install',
      { skill: 'example-org/product-kit', pack: true, channel: 'here', alwaysApply: 'conductor', reason: 'Product work there.' },
      ctx(),
    )
    expect(proposed.isError).toBeFalsy()
    const pid = (proposed.output as { id: string }).id
    const review = await t.req<Api.ProposalDetail>('GET', `/api/proposals/${pid}`)
    expect(review.body.skill).toMatchObject({
      pack: true,
      alwaysApply: 'conductor',
      channel: { place: PLACE, integration: 'slack', channel: 'C0TEST0001' },
      project: null,
    })
    const approved = await t.req<Api.ProposalDecision>('POST', `/api/proposals/${pid}/approve`, {})
    expect(approved.status).toBe(200)
    const installed = await s.skills.list({ scope: { type: 'channel', place: PLACE } })
    expect(installed.find((k) => k.data.name === 'conductor')!.data.apply).toBe('always')
    expect(installed).toHaveLength(3)
    // Now loaded in this session (it is in the channel), and not offered elsewhere.
    const listed = await s.tools.execute('skills.list', {}, ctx())
    expect((listed.output as { skills: { name: string }[] }).skills.map((k) => k.name)).toEqual(
      expect.arrayContaining(['conductor', 'interviews', 'spec-writer']),
    )
  })
})
