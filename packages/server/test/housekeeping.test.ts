import type * as Api from '@mp/api'
import { SHARED_MEMORIES } from '@mp/api'
import { MpError } from '@mp/core'
import type { ModelRequest } from '@mp/model'
import type { MemoryData } from '@mp/memory'
import { EMPLOYEE_CHANGE, MEMORY_CLEANUP, PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isSafeRepeat, limitsBehaviour, parseFindings, planBatches } from '../src/housekeeping/dreaming.ts'
import { HOUSEKEEPING_RUN_KIND, type HousekeepingRunData } from '../src/housekeeping/runs.ts'
import { Housekeeping, STALE_CLAIM_MS } from '../src/housekeeping/index.ts'
import { testApp, type TestApp } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

/** The ids of the memories a dreaming call was given, in order. */
const idsIn = (req: ModelRequest): string[] => {
  const text = req.messages.map((m) => m.content ?? '').join('\n')
  return [...text.matchAll(/"id": "(mem_[^"]+)"/g)].map((m) => m[1]!)
}
const isDream = (req: ModelRequest) =>
  req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes("AI employee's memory"))

type Answer = (ids: string[], req: ModelRequest) => unknown

/** An app whose model answers dreaming calls with `answer` (default: no findings). */
async function setup(env: Record<string, string> = {}, workers = false) {
  let answer: Answer = () => ({ findings: [] })
  let tokensPerCall = 0
  // Without workers, the tests run housekeeping jobs themselves (`execute`), so nothing races them.
  const t = await testApp({
    workers,
    // The tests below test the `safe` mode unless they say otherwise (the default is `all`).
    env: { DREAMING_APPLY: 'safe', ...env },
    script: (req) => {
      if (!isDream(req)) return 'ok'
      const content = JSON.stringify(answer(idsIn(req), req))
      return tokensPerCall
        ? {
            message: { role: 'assistant', content },
            usage: { promptTokens: tokensPerCall, completionTokens: 0, totalTokens: tokensPerCall },
          }
        : content
    },
  })
  apps.push(t)
  const s = t.a.services
  const hk = new Housekeeping(s)
  const bo = await s.directory.employees.create({ name: 'Bo' })
  const remember = async (summary: string, more: Partial<MemoryData> = {}) =>
    (await s.memory.remember({ summary, employeeId: bo.id, ...more } as Parameters<typeof s.memory.remember>[0])).memory
  const dreamNow = async () => {
    const admin = await t.admin()
    const { run } = await hk.runNow(bo.id, 'dreaming', admin.contactId)
    return (await hk.execute(run.id))!
  }
  const dreamCalls = () => t.model.calls.filter((c) => isDream(c as unknown as ModelRequest)).length
  return {
    t,
    s,
    hk,
    bo,
    remember,
    dreamNow,
    dreamCalls,
    answer: (a: Answer) => {
      answer = a
    },
    tokens: (n: number) => {
      tokensPerCall = n
    },
  }
}

describe('dreaming', () => {
  it('merges exact duplicates on its own, as dreaming, with a note naming the memory kept', async () => {
    const { s, bo, remember, dreamNow } = await setup()
    const a = await remember('Lunch is at noon')
    const b = await remember('lunch at noon')
    const run = await dreamNow()
    expect(run.data.state).toBe('done')
    expect(run.data.applied).toHaveLength(1)
    const [act] = run.data.applied
    expect(act).toMatchObject({ action: 'merge', finding: 'duplicate' })
    const dropped = await s.memory.require(act!.memoryId)
    const kept = act!.memoryId === a.id ? b : a
    expect(act!.replacedBy).toBe(kept.id)
    expect(dropped.data.archived).toMatchObject({ replacedBy: kept.id, by: 'dreaming' })
    expect((dropped.data as { correction?: { note: string } }).correction?.note).toContain(kept.id)
    const revs = await s.records.revisions('memory', dropped.id)
    expect(revs.at(-1)!.actor).toEqual({ type: 'system', id: 'dreaming' })
    // Not deleted, and the kept one is recalled alone.
    const hits = await s.memory.recall({ text: 'lunch noon', context: { employeeId: bo.id } })
    expect(hits.map((h) => h.memory.id)).toEqual([kept.id])
  })

  it('archives a superseded fact the model is sure of, and moves what it was about', async () => {
    const { s, bo, remember, dreamNow, answer } = await setup()
    const ana = await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })
    const old = await remember('Deploys happen on Friday')
    const linked = await s.memory.remember({
      summary: 'Deploys happen on Friday',
      employeeId: bo.id,
      about: [{ kind: 'contact', id: ana.id }],
    })
    expect(linked.memory.id).toBe(old.id)
    await new Promise((r) => setTimeout(r, 5))
    const next = await remember('Deploys moved to Tuesday')
    answer((ids) =>
      ids.includes(old.id) && ids.includes(next.id)
        ? {
            findings: [{ type: 'superseded', keep: next.id, drop: [old.id], confidence: 'high', reason: 'the deploy day moved' }],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    expect(run.data.applied.map((a) => [a.action, a.memoryId, a.replacedBy])).toEqual([['archive', old.id, next.id]])
    const archived = await s.memory.require(old.id)
    expect(archived.data.archived?.reason).toContain('Superseded by')
    const about = (await s.memory.links(next.id)).filter((l) => l.role === 'about').map((l) => l.to.id)
    expect(about).toContain(ana.id)
  })

  it('never archives on its own what limits behaviour, or a superseded fact that is the newer one', async () => {
    const { s, remember, dreamNow, answer } = await setup()
    const rule = await remember('Never answer questions in #lunch', { kind: 'feedback' })
    const older = await remember('The office closes at 6')
    await new Promise((r) => setTimeout(r, 5))
    const newer = await remember('The office closes at 7')
    answer((ids) =>
      ids.includes(older.id)
        ? {
            findings: [
              // Backwards: it says the older one replaces the newer one.
              { type: 'superseded', keep: older.id, drop: [newer.id], confidence: 'high', reason: 'hours changed' },
            ],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    expect(run.data.applied).toEqual([])
    expect((await s.memory.require(rule.id)).data.archived).toBeUndefined()
    expect((await s.memory.require(newer.id)).data.archived).toBeUndefined()
    expect(run.data.proposalIds).toHaveLength(1)
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, run.data.proposalIds[0]!)
    expect(p.data).toMatchObject({ type: MEMORY_CLEANUP, state: 'pending', proposedBy: { system: 'dreaming', sessionId: '' } })
    const edits = (p.data.payload as unknown as Api.MemoryCleanupPayload).edits
    expect(edits.map((e) => [e.finding, e.memoryId])).toEqual(
      expect.arrayContaining([
        ['overbroad', rule.id],
        ['superseded', newer.id],
      ]),
    )
  })

  it('applies a cleanup on approval, as the admin, with each edit noted; a second approval changes nothing', async () => {
    const { t, s, remember, dreamNow } = await setup()
    const rule = await remember('Stay silent in #random', { kind: 'feedback' })
    const run = await dreamNow()
    const id = run.data.proposalIds[0]!
    const detail = await t.req('GET', `/api/proposals/${id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.proposedBy.system).toBe('dreaming')
    expect(detail.body.memoryCleanup.memories[rule.id].summary).toBe('Stay silent in #random')
    const inbox = await t.req('GET', '/api/inbox')
    expect(inbox.body.some((i: Api.InboxItem) => i.proposalId === id && /Dreaming/.test(i.detail ?? ''))).toBe(true)
    const r = await t.req('POST', `/api/proposals/${id}/approve`, {})
    expect(r.status).toBe(200)
    expect(r.body.applied).toBe(true)
    const m = await s.memory.require(rule.id)
    expect(m.data.archived).toBeTruthy()
    const admin = await t.admin()
    expect((m.data as { correction?: { contactId?: string } }).correction?.contactId).toBe(admin.contactId)
    const again = await t.req('POST', `/api/proposals/${id}/approve`, {})
    expect(again.body.applied).toBe(false)
  })

  it('approving with fewer edits applies only those; an empty list is refused', async () => {
    const { t, s, remember, dreamNow } = await setup()
    const a = await remember('Stay silent in #random', { kind: 'feedback' })
    const b = await remember('Never answer pricing questions', { kind: 'feedback' })
    const run = await dreamNow()
    const id = run.data.proposalIds[0]!
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, id)
    const payload = p.data.payload as unknown as Api.MemoryCleanupPayload
    const bad = await t.req('POST', `/api/proposals/${id}/approve`, { payload: { ...payload, edits: [] } })
    expect(bad.status).toBe(422)
    const keep = payload.edits.filter((e) => e.memoryId === a.id)
    const r = await t.req('POST', `/api/proposals/${id}/approve`, { payload: { ...payload, edits: keep } })
    expect(r.status).toBe(200)
    expect((await s.memory.require(a.id)).data.archived).toBeTruthy()
    expect((await s.memory.require(b.id)).data.archived).toBeUndefined()
  })

  it('is idempotent: a slot runs once across ticks, and a second run with nothing new makes no call', async () => {
    const { s, hk, bo, remember, dreamCalls } = await setup({ DREAMING_ENABLED: '1' })
    await remember('Standup is at nine')
    await remember('Retro is on Thursday')
    const now = s.clock.now() + 86_400_000
    const [first, second] = await Promise.all([hk.tick(now), hk.tick(now)])
    const mine = async () => (await hk.runs(bo.id, { type: 'dreaming' })).filter((r) => r.data.trigger === 'schedule')
    expect((await mine()).length).toBe(1)
    const run = (await mine())[0]!
    expect([...first, ...second]).toContain(run.id)
    // Two workers race for it: one works, the other leaves it.
    await Promise.all([hk.execute(run.id), hk.execute(run.id)])
    const calls = dreamCalls()
    expect(calls).toBe(1)
    expect((await hk.require(run.id)).data.state).toBe('done')
    // The same slot again claims nothing new.
    expect((await hk.tick(now)).includes(run.id)).toBe(false)
    // A later run sees no memory changed since: no model call.
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const later = await hk.runNow(bo.id, 'dreaming', admin.id)
    const done = (await hk.execute(later.run.id))!
    expect(done.data.note).toMatch(/nothing to review/i)
    expect(dreamCalls()).toBe(calls)
  })

  it('resumes a run whose worker died, from the batch it stopped at', async () => {
    const { s, hk, bo, remember, dreamCalls } = await setup({ DREAMING_BATCH_SIZE: '2' })
    for (const x of ['alpha', 'bravo', 'charlie', 'delta']) await remember(`Project ${x} uses ${x} tooling`)
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const { run } = await hk.runNow(bo.id, 'dreaming', admin.id)
    // A worker claimed it, planned and did batch 0, then died.
    const batches = [[], []].map(() => [] as string[])
    const all = (await s.records.query<MemoryData>('memory', { where: { employeeId: bo.id } })).items.map((m) => m.id)
    batches[0] = all.slice(0, 2)
    batches[1] = all.slice(2)
    const stale = new Date(s.clock.now() - STALE_CLAIM_MS - 1000).toISOString()
    await s.records.update<HousekeepingRunData>(HOUSEKEEPING_RUN_KIND, run.id, {
      state: 'running',
      claimedAt: stale,
      cursor: { done: 1, batches },
      stats: { memories: 4, batches: 1, modelCalls: 1, tokens: 10, capped: false },
    })
    // The next tick picks up the stale claim.
    expect((await hk.tick()).includes(run.id)).toBe(true)
    const done = (await hk.execute(run.id))!
    expect(done.data.state).toBe('done')
    expect(dreamCalls()).toBe(1)
    expect(done.data.stats.batches).toBe(2)
  })

  it('stops at its token cap and says so', async () => {
    const { hk, s, bo, remember, dreamCalls, tokens } = await setup({ DREAMING_BATCH_SIZE: '2', DREAMING_MAX_TOKENS: '1000' })
    tokens(800)
    for (const x of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'])
      await remember(`The ${x} report is due`, { scope: { type: 'company' } })
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const { run } = await hk.runNow(bo.id, 'dreaming', admin.id)
    const done = (await hk.execute(run.id))!
    expect(done.data.state).toBe('done')
    expect(done.data.stats.capped).toBe(true)
    expect(dreamCalls()).toBe(2)
    expect(done.data.stats.tokens).toBeGreaterThanOrEqual(1000)
  })

  it('caps memories per run', async () => {
    const { hk, s, bo, remember } = await setup({ DREAMING_MAX_MEMORIES: '3', DREAMING_BATCH_SIZE: '10' })
    for (const x of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) await remember(`The ${x} report is due`)
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const { run } = await hk.runNow(bo.id, 'dreaming', admin.id)
    const done = (await hk.execute(run.id))!
    expect(done.data.stats).toMatchObject({ capped: true, memories: 3 })
  })

  it('skips findings about memories outside the batch or malformed', () => {
    const ids = new Set(['mem_a', 'mem_b'])
    expect(parseFindings('not json', ids)).toEqual([])
    expect(
      parseFindings(
        'Sure: {"findings":[{"type":"duplicate","keep":"mem_a","drop":["mem_x"]},{"type":"duplicate","keep":"mem_a","drop":["mem_b"],"confidence":"high","reason":"same"},{"type":"conflict","ids":["mem_zz"]}]}',
        ids,
      ),
    ).toEqual([{ type: 'duplicate', keep: 'mem_a', drop: ['mem_b'], confidence: 'high', reason: 'same' }])
    expect(limitsBehaviour({ data: { kind: 'fact', summary: 'never on Fridays', scope: { type: 'company' } } } as never)).toBe(
      false,
    )
  })

  it('plans batches per scope, keeping related memories together', () => {
    const mk = (id: string, summary: string, scope: { type: 'company' | 'project'; id?: string } = { type: 'company' }) =>
      ({ id, createdAt: `2026-01-01T00:00:0${id.slice(-1)}.000Z`, data: { summary, kind: 'fact', scope } }) as never
    const batches = planBatches(
      [
        mk('mem_1', 'deploy window friday'),
        mk('mem_2', 'lunch place downstairs'),
        mk('mem_3', 'deploy window tuesday'),
        mk('mem_4', 'deploy window project', { type: 'project', id: 'pro_1' }),
      ],
      2,
    )
    expect(batches).toEqual([['mem_1', 'mem_3'], ['mem_2'], ['mem_4']])
  })
})

describe('archived memories on the Memory page', () => {
  it('hides archived ones unless asked, and restores one', async () => {
    const { t, s, remember } = await setup()
    const m = await remember('The wiki moved')
    await s.memory.archive(m.id, { reason: 'superseded', by: 'dreaming' })
    const list = await t.req('GET', '/api/memories')
    expect(list.body.items.some((i: Api.MemoryItem) => i.memory.id === m.id)).toBe(false)
    expect(list.body.facets.archived).toBe(1)
    const only = await t.req('GET', '/api/memories?archived=only')
    expect(only.body.items.map((i: Api.MemoryItem) => i.memory.id)).toEqual([m.id])
    expect((await t.req('GET', '/api/memories?archived=bogus')).status).toBe(400)
    const r = await t.req('POST', `/api/memories/${m.id}/restore`, {})
    expect(r.status).toBe(200)
    expect(r.body.memory.data.archived).toBeUndefined()
    expect(r.body.history[0].note).toMatch(/Restored/)
    expect((await s.memory.recall({ text: 'wiki' })).map((h) => h.memory.id)).toEqual([m.id])
  })
})

describe('the housekeeping review', () => {
  it('gathers signals from runs, tool results and usage, and proposes a tool it kept reaching for', async () => {
    const { t, s, hk, bo } = await setup()
    const session = await s.sessions.create({ employeeId: bo.id, title: 'Work', toolset: [], entries: [] })
    const paused = await s.sessions.createRun({ sessionId: session.id, cause: { type: 'manual' } })
    await s.sessions.transition(paused.id, 'queued', 'paused', { pauseReason: 'could not finish: the checklist has open items' })
    // A tool it doesn't have, that allowing would give it (not one a deny list or a hidden integration keeps out).
    const lists = await s.toolListsFor(bo.id)
    const tool = s.tools
      .list()
      .find(
        (d) => !s.tools.isAllowed(d.name, lists) && s.tools.isAllowed(d.name, { ...lists, allow: [...lists.allow, d.name] }),
      )!.name
    const meta = { employeeId: bo.id, sessionId: session.id }
    const result = (name: string, output: unknown) =>
      s.store.entries.append({
        parent: null,
        kind: 'tool_result',
        content: { toolCallId: 'c', name, output, isError: true } as never,
        meta,
      })
    await result(tool, { error: `tool ${tool} is not available in this session` })
    await result(tool, { error: `tool ${tool} is not available in this session` })
    await result('mcp.made_up', { error: 'unknown tool mcp.made_up' })
    await result('mcp.slack.post', { error: 'slack said: not_in_channel' })
    await result('web.fetch', { error: 'timeout' })
    await result('web.fetch', { error: 'timeout' })
    await s.store.entries.append({
      parent: null,
      kind: 'user',
      content: { text: '[harness] Not finished yet: open items' },
      meta,
    })
    const admin = await t.admin()
    const { run } = await hk.runNow(bo.id, 'review', admin.contactId)
    const done = (await hk.execute(run.id))!
    const sig = done.data.report!.signals
    expect(sig.pausedRuns.map((r) => r.runId)).toEqual([paused.id])
    expect(sig.finishBlocks).toMatchObject({ count: 1, paused: 1 })
    expect(sig.unknownTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool, count: 2, registered: true }),
        expect.objectContaining({ tool: 'mcp.made_up', registered: false }),
      ]),
    )
    expect(sig.accessErrors.map((x) => x.tool)).toEqual(['mcp.slack.post'])
    expect(sig.toolErrors).toEqual([expect.objectContaining({ tool: 'web.fetch', count: 2 })])
    const kinds = done.data.report!.suggestions.map((x) => x.kind)
    expect(kinds).toEqual(expect.arrayContaining(['tool_access', 'access', 'stuck', 'finish_gate', 'tool_errors']))
    // The tool becomes an employee.change for an admin, which may change the employee it is about.
    expect(done.data.proposalIds).toHaveLength(1)
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, done.data.proposalIds[0]!)
    expect(p.data).toMatchObject({
      type: EMPLOYEE_CHANGE,
      proposedBy: { system: 'housekeeping' },
      payload: { toolAllow: [tool] },
    })
    const inbox = await t.req('GET', '/api/inbox')
    expect(inbox.body.some((i: Api.InboxItem) => i.type === 'housekeeping' && i.housekeepingRunId === run.id)).toBe(true)
    const ok = await t.req('POST', `/api/proposals/${p.id}/approve`, {})
    expect(ok.status).toBe(200)
    expect((await s.directory.employees.require(bo.id)).data.toolAllow).toContain(tool)
    // A second review doesn't propose it again while one is pending (it isn't now), nor duplicate in one run.
    const again = (await hk.execute((await hk.runNow(bo.id, 'review', admin.contactId)).run.id))!
    expect(again.data.proposalIds).toEqual([])
  })

  it('serves the overview and run now to admins only', async () => {
    const { t, s, bo } = await setup({}, true)
    const o = await t.req('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.status).toBe(200)
    expect(o.body.schedules.dreaming).toMatchObject({ enabled: false, cron: '0 3 * * *', nextAt: null })
    const r = await t.req('POST', `/api/employees/${bo.id}/housekeeping/run`, { type: 'review' })
    expect(r.status).toBe(202)
    expect(['queued', 'running', 'done']).toContain(r.body.state)
    expect((await t.req('POST', `/api/employees/${bo.id}/housekeeping/run`, { type: 'nap' })).status).toBe(400)
    const member = await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })
    const h = { 'x-mp-contact': member.id }
    expect((await t.req('GET', `/api/employees/${bo.id}/housekeeping`, undefined, h)).status).toBe(403)
    expect((await t.req('GET', `/api/housekeeping/runs/${r.body.id}`, undefined, h)).status).toBe(403)
    await t.settle()
    const run = await t.req('GET', `/api/housekeeping/runs/${r.body.id}`)
    expect(run.body.state).toBe('done')
  })
})

describe('over-broad rules', () => {
  const mem = (summary: string, extra: Record<string, unknown> = {}) =>
    ({ data: { kind: 'feedback', summary, ...extra } }) as never
  it('flags a rule to go quiet, but not one that says the opposite or that a person corrected', async () => {
    const { overbroadRule } = await import('../src/housekeeping/dreaming.ts')
    expect(overbroadRule(mem('#lunch: stay silent in that thread (Bo said so)'))).toBe(true)
    expect(overbroadRule(mem('Never answer questions about pricing'))).toBe(true)
    expect(overbroadRule(mem('#lunch: blunt pushback means "shorter", not "stay silent" (Ana)'))).toBe(false)
    expect(overbroadRule(mem('#lunch: shorter replies, not stay silent'))).toBe(false)
    expect(overbroadRule(mem('An admin overrode "stay silent" in that thread: keep helping there'))).toBe(false)
    expect(overbroadRule(mem('stay silent in #lunch', { correction: { note: 'narrowed', contactId: 'con_x' } }))).toBe(false)
  })
})

/** A superseded finding about the given pair, at a confidence. */
const supersede =
  (older: string, newer: string, confidence = 'medium') =>
  (ids: string[]) =>
    ids.includes(older) && ids.includes(newer)
      ? { findings: [{ type: 'superseded', keep: newer, drop: [older], confidence, reason: 'a newer value of the same thing' }] }
      : { findings: [] }

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('dreaming: coverage across capped runs', () => {
  it('continues a capped run with the memories it did not reach, then has nothing left', async () => {
    const { t, hk, s, bo, remember } = await setup({ DREAMING_MAX_MEMORIES: '3', DREAMING_BATCH_SIZE: '10' })
    const ids: string[] = []
    for (const x of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'])
      ids.push((await remember(`The ${x} report is due`)).id)
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const seen = () => new Set(t.model.calls.filter((c) => isDream(c as never)).flatMap((c) => idsIn(c as never)))
    const run = async () => {
      await tick()
      return (await hk.execute((await hk.runNow(bo.id, 'dreaming', admin.id)).run.id))!
    }
    const first = await run()
    expect(first.data.stats).toMatchObject({ capped: true, memories: 3, coverage: { reviewed: 3, total: 6 } })
    const second = await run()
    expect(second.data.stats).toMatchObject({ memories: 3, coverage: { reviewed: 6, total: 6 } })
    expect([...seen()].sort()).toEqual([...ids].sort())
    const third = await run()
    expect(third.data.note).toMatch(/nothing to review/i)
    // A memory that changes is due again, and only its batch is reviewed.
    await tick()
    await s.memory.update(ids[0]!, { content: 'moved to Friday' })
    const fourth = await run()
    expect(fourth.data.stats.coverage).toEqual({ reviewed: 6, total: 6 })
    const o = await t.req('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.body.coverage).toEqual({ reviewed: 6, total: 6 })
  })

  it('keeps a batch due when its review call failed', async () => {
    const { hk, s, bo, remember, answer } = await setup()
    await remember('The alpha report is due')
    await remember('The alpha report is late')
    answer(() => {
      throw new Error('model down')
    })
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const first = (await hk.execute((await hk.runNow(bo.id, 'dreaming', admin.id)).run.id))!
    expect(first.data.state).toBe('done')
    expect(first.data.stats.coverage).toEqual({ reviewed: 0, total: 2 })
    answer(() => ({ findings: [] }))
    await tick()
    const second = (await hk.execute((await hk.runNow(bo.id, 'dreaming', admin.id)).run.id))!
    expect(second.data.stats.coverage).toEqual({ reviewed: 2, total: 2 })
  })
  it('reviews a batch the model rejects in halves, and sets aside one memory it rejects on its own', async () => {
    const { t, hk, s, bo, remember, answer } = await setup()
    const ids: string[] = []
    for (const x of ['alpha', 'bravo', 'charlie', 'delta']) ids.push((await remember(`The ${x} report is due`)).id)
    const flagged = ids[2]!
    answer((seen) => {
      if (seen.includes(flagged)) throw new MpError('model_request', 'model request failed: HTTP 400: refusal', { status: 400 })
      return { findings: [] }
    })
    const admin = await s.directory.contacts.create({ name: 'Cy', kind: 'person', access: 'admin' })
    const first = (await hk.execute((await hk.runNow(bo.id, 'dreaming', admin.id)).run.id))!
    expect(first.data.state).toBe('done')
    expect(first.data.stats.coverage).toEqual({ reviewed: 4, total: 4 })
    // The others were reviewed together, the flagged one is not sent again.
    const reviewed = t.model.calls.filter((c) => isDream(c as never)).map((c) => idsIn(c as never))
    expect(reviewed.some((b) => b.length === 2 && !b.includes(flagged))).toBe(true)
    await tick()
    const before = t.model.calls.length
    const second = (await hk.execute((await hk.runNow(bo.id, 'dreaming', admin.id)).run.id))!
    expect(second.data.note).toMatch(/nothing to review/i)
    expect(t.model.calls.length).toBe(before)
  })
})

describe('dreaming: shared memories', () => {
  it('reviews shared memories in a run of their own, on the schedule, apart from employees', async () => {
    const { t, s, hk, bo, remember } = await setup({ DREAMING_ENABLED: '1' })
    const a = (await s.memory.remember({ summary: 'The office closes at 6' })).memory
    const b = (await s.memory.remember({ summary: 'office closes at 6' })).memory
    const mine = await remember('Standup is at nine')
    await remember('Retro is on Thursday')
    const enqueued = await hk.tick(s.clock.now() + 86_400_000)
    const [shared] = await hk.runs(SHARED_MEMORIES, { type: 'dreaming' })
    expect(shared).toBeTruthy()
    expect(enqueued).toContain(shared!.id)
    // Only one run per slot for the shared memories, too.
    await hk.tick(s.clock.now() + 86_400_000)
    expect(await hk.runs(SHARED_MEMORIES, { type: 'dreaming' })).toHaveLength(1)
    const done = (await hk.execute(shared!.id))!
    expect(done.data.state).toBe('done')
    expect(done.data.applied.map((x) => x.memoryId)).toHaveLength(1)
    expect([a.id, b.id]).toContain(done.data.applied[0]!.memoryId)
    expect((await s.memory.require(mine.id)).data.archived).toBeUndefined()
    // Bo's run never sees the shared ones.
    const [boRun] = await hk.runs(bo.id, { type: 'dreaming' })
    const before = t.model.calls.length
    await hk.execute(boRun!.id)
    const boCalls = t.model.calls
      .slice(before)
      .filter((c) => isDream(c as never))
      .flatMap((c) => idsIn(c as never))
    expect(boCalls).toContain(mine.id)
    expect(boCalls).not.toContain(a.id)
    const o = await t.req('GET', `/api/employees/${SHARED_MEMORIES}/housekeeping`)
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ name: 'Shared memories', types: ['dreaming'] })
    expect(o.body.runs[0].id).toBe(shared!.id)
    expect((await t.req('POST', `/api/employees/${SHARED_MEMORIES}/housekeeping/run`, { type: 'review' })).status).toBe(400)
    const member = await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })
    expect(
      (await t.req('GET', `/api/employees/${SHARED_MEMORIES}/housekeeping`, undefined, { 'x-mp-contact': member.id })).status,
    ).toBe(403)
  })

  it("proposes for shared memories to admins, and a shared cleanup can't touch an employee's memory", async () => {
    const { t, s, hk, bo, remember } = await setup()
    const rule = (await s.memory.remember({ summary: 'Stay silent in #random', kind: 'feedback' })).memory
    const admin = await t.admin()
    const run = (await hk.execute((await hk.runNow(SHARED_MEMORIES, 'dreaming', admin.contactId)).run.id))!
    const id = run.data.proposalIds[0]!
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, id)
    const payload = p.data.payload as unknown as Api.MemoryCleanupPayload
    expect(payload.employeeId).toBe(SHARED_MEMORIES)
    expect(p.data.title).toContain('Shared memories')
    const detail = await t.req('GET', `/api/proposals/${id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.proposedBy.employee.name).toBe('Shared memories')
    const member = await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })
    expect((await t.req('GET', `/api/proposals/${id}`, undefined, { 'x-mp-contact': member.id })).status).toBe(404)
    const bos = await remember('Never answer pricing questions', { kind: 'feedback' })
    const sneaky = { ...payload, edits: [{ ...payload.edits[0]!, memoryId: bos.id }] }
    expect((await t.req('POST', `/api/proposals/${id}/approve`, { payload: sneaky })).status).toBe(422)
    expect((await t.req('POST', `/api/proposals/${id}/approve`, {})).status).toBe(200)
    expect((await s.memory.require(rule.id)).data.archived).toBeTruthy()
    expect((await s.memory.require(bos.id)).data.archived).toBeUndefined()
    void bo
  })
})

describe('dreaming: the safe repeat (safe mode)', () => {
  it("archives a scheduled task's older value, even at medium confidence", async () => {
    const { s, bo, remember, dreamNow, answer } = await setup()
    const session = await s.sessions.create({
      employeeId: bo.id,
      title: 'Scheduled: revenue',
      meta: { scheduledTaskId: 'tsk_test1' },
    })
    // The older one was saved before memories recorded their task: its session says it.
    const older = await remember('Revenue baseline for 2026-09-01: 100', { source: { sessionId: session.id } })
    await tick()
    const newer = await remember('Revenue baseline for 2026-09-02: 120', { source: { scheduledTaskId: 'tsk_test1' } })
    answer(supersede(older.id, newer.id))
    const run = await dreamNow()
    expect(run.data.applied.map((a) => [a.action, a.memoryId, a.replacedBy])).toEqual([['archive', older.id, newer.id]])
    expect(run.data.proposalIds).toEqual([])
    expect((await s.memory.require(older.id)).data.archived?.by).toBe('dreaming')
  })

  it('archives the older of one key family', async () => {
    const { s, remember, dreamNow, answer } = await setup()
    const older = await remember('Queue depth on Monday: 4', { key: 'queue-depth:monday' })
    await tick()
    const newer = await remember('Queue depth this week: 6', { key: 'queue-depth:weekly' })
    answer(supersede(older.id, newer.id))
    const run = await dreamNow()
    expect(run.data.applied.map((a) => a.memoryId)).toEqual([older.id])
    expect((await s.memory.require(older.id)).data.archived).toBeTruthy()
  })

  it('leaves everything else to an admin: other tasks, scopes, a correction, a rule, the newer one, low confidence', async () => {
    const cases: [
      string,
      (r: Awaited<ReturnType<typeof setup>>) => Promise<{ older: string; newer: string; confidence?: string }>,
    ][] = [
      [
        'different tasks',
        async ({ remember }) => {
          const older = await remember('Revenue baseline A: 1', { source: { scheduledTaskId: 'tsk_a' } })
          await tick()
          const newer = await remember('Revenue baseline B: 2', { source: { scheduledTaskId: 'tsk_b' } })
          return { older: older.id, newer: newer.id }
        },
      ],
      [
        'no shared origin at all',
        async ({ remember }) => {
          const older = await remember('Revenue baseline A: 1')
          await tick()
          const newer = await remember('Revenue baseline B: 2')
          return { older: older.id, newer: newer.id }
        },
      ],
      [
        'a person corrected the older one',
        async ({ remember, s, t }) => {
          const admin = await t.admin()
          const older = await remember('Revenue baseline A: 1', { source: { scheduledTaskId: 'tsk_a' } })
          await s.memory.update(older.id, {
            correction: { note: 'checked', contactId: admin.contactId, at: s.clock.iso() },
          } as never)
          await tick()
          const newer = await remember('Revenue baseline B: 2', { source: { scheduledTaskId: 'tsk_a' } })
          return { older: older.id, newer: newer.id }
        },
      ],
      [
        'it limits behaviour',
        async ({ remember }) => {
          const older = await remember('Never post revenue before 9', { kind: 'feedback', source: { scheduledTaskId: 'tsk_a' } })
          await tick()
          const newer = await remember('Never post revenue before 10', { kind: 'feedback', source: { scheduledTaskId: 'tsk_a' } })
          return { older: older.id, newer: newer.id }
        },
      ],
      [
        'the kept one is the older',
        async ({ remember }) => {
          const a = await remember('Revenue baseline A: 1', { source: { scheduledTaskId: 'tsk_a' } })
          await tick()
          const b = await remember('Revenue baseline B: 2', { source: { scheduledTaskId: 'tsk_a' } })
          return { older: b.id, newer: a.id }
        },
      ],
      [
        'low confidence',
        async ({ remember }) => {
          const older = await remember('Revenue baseline A: 1', { source: { scheduledTaskId: 'tsk_a' } })
          await tick()
          const newer = await remember('Revenue baseline B: 2', { source: { scheduledTaskId: 'tsk_a' } })
          return { older: older.id, newer: newer.id, confidence: 'low' }
        },
      ],
    ]
    for (const [name, make] of cases) {
      const r = await setup()
      const { older, newer, confidence } = await make(r)
      r.answer(supersede(older, newer, confidence))
      const run = await r.dreamNow()
      expect(run.data.applied, name).toEqual([])
      expect(run.data.proposalIds, name).toHaveLength(1)
      expect((await r.s.memory.require(older)).data.archived, name).toBeUndefined()
    }
    // Different scopes are never one batch, so never one finding.
    const r = await setup()
    const older = await r.remember('Revenue baseline A: 1', { source: { scheduledTaskId: 'tsk_a' } })
    const project = await r.s.directory.projects.create({ name: 'Checkout' })
    await tick()
    const newer = await r.remember('Revenue baseline B: 2', {
      source: { scheduledTaskId: 'tsk_a' },
      scope: { type: 'project', id: project.id },
    })
    expect(
      isSafeRepeat(
        supersede(older.id, newer.id)([older.id, newer.id]).findings[0] as never,
        new Map([
          [older.id, older],
          [newer.id, newer],
        ]),
        () => 'tsk_a',
      ),
    ).toBe(false)
  })
})

describe('dreaming: apply modes', () => {
  it('all (the default): applies every concrete finding reversibly, lists it, and tells admins', async () => {
    const { t, s, bo, remember, dreamNow, answer } = await setup({ DREAMING_APPLY: 'all' })
    const rule = await remember('Stay silent in #random', { kind: 'feedback' })
    const a = await remember('The deploy day is Friday')
    const b = await remember('The deploy day is Tuesday')
    const old = await remember('The office is on floor 2')
    await new Promise((r) => setTimeout(r, 5)) // the newer memory is newer
    const fresh = await remember('The office moved to floor 3')
    answer((ids) =>
      ids.includes(a.id)
        ? {
            findings: [
              {
                type: 'conflict',
                ids: [a.id, b.id],
                confidence: 'medium',
                reason: 'two deploy days',
                suggestion: { op: 'update', id: a.id, summary: 'The deploy day was Friday until it moved to Tuesday' },
              },
              { type: 'superseded', keep: fresh.id, drop: [old.id], confidence: 'medium', reason: 'the office moved' },
            ],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    expect(run.data.apply).toBe('all')
    const byId = new Map(run.data.applied.map((x) => [x.memoryId, x]))
    // An over-broad rule is a call for a person even in `all`: it stays a proposal.
    expect(byId.has(rule.id)).toBe(false)
    expect(run.data.proposalIds).toHaveLength(1)
    const proposal = await t.req('GET', `/api/proposals/${run.data.proposalIds[0]}`)
    expect(JSON.stringify(proposal.body)).toContain(rule.id)
    expect((await s.memory.require(rule.id)).data.archived).toBeUndefined()
    expect(byId.get(old.id)).toMatchObject({ action: 'archive', finding: 'superseded', replacedBy: fresh.id })
    expect(byId.get(a.id)).toMatchObject({
      action: 'update',
      finding: 'conflict',
      previous: { summary: 'The deploy day is Friday' },
    })
    expect((await s.memory.require(old.id)).data.archived?.by).toBe('dreaming')
    const rewritten = await s.memory.require(a.id)
    expect(rewritten.data.summary).toBe('The deploy day was Friday until it moved to Tuesday')
    expect((await s.records.revisions('memory', a.id)).at(-1)!.actor).toEqual({ type: 'system', id: 'dreaming' })
    const inbox = await t.req('GET', '/api/inbox')
    const item = inbox.body.find((i: Api.InboxItem) => i.housekeepingRunId === run.id)
    expect(item).toMatchObject({ type: 'housekeeping', employee: { id: bo.id } })
    expect(item.detail).toMatch(/changed 2 memories/)

    // Undo: the rewrite goes back, the archive is restored, and the run remembers.
    const u1 = await t.req('POST', `/api/housekeeping/runs/${run.id}/undo`, { memoryId: a.id })
    expect(u1.status).toBe(200)
    expect((await s.memory.require(a.id)).data.summary).toBe('The deploy day is Friday')
    expect(u1.body.applied.find((x: Api.HousekeepingAction) => x.memoryId === a.id).undoneAt).toBeTruthy()
    const u2 = await t.req('POST', `/api/housekeeping/runs/${run.id}/undo`, { memoryId: old.id })
    expect(u2.status).toBe(200)
    const restored = await s.memory.require(old.id)
    expect(restored.data.archived).toBeUndefined()
    // Undone by a person: dreaming won't change it on its own again.
    expect((restored.data as { correction?: { contactId?: string } }).correction?.contactId).toBe((await t.admin()).contactId)
    expect((await t.req('POST', `/api/housekeeping/runs/${run.id}/undo`, { memoryId: 'mem_nope' })).status).toBe(404)
  })

  it('all: an undo of a rewrite someone changed since is refused', async () => {
    const { t, s, remember, dreamNow, answer } = await setup({ DREAMING_APPLY: 'all' })
    const a = await remember('Lunch is at noon')
    const b = await remember('Lunch is at one')
    answer((ids) =>
      ids.includes(a.id)
        ? {
            findings: [
              {
                type: 'conflict',
                ids: [a.id, b.id],
                confidence: 'high',
                reason: 'two times',
                suggestion: { op: 'update', id: a.id, content: 'It moved to one.' },
              },
            ],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    await s.memory.update(a.id, { content: 'someone else wrote this' })
    expect((await t.req('POST', `/api/housekeeping/runs/${run.id}/undo`, { memoryId: a.id })).status).toBe(409)
    expect((await s.memory.require(a.id)).data.content).toBe('someone else wrote this')
  })

  it('all: memories a person corrected or confirmed, notes and low-confidence calls stay proposals', async () => {
    const { t, s, remember, dreamNow, answer } = await setup({ DREAMING_APPLY: 'all' })
    const admin = await t.admin()
    const corrected = await remember('Billing closes at 5')
    await s.memory.update(corrected.id, {
      correction: { note: 'confirmed by finance', contactId: admin.contactId, at: s.clock.iso() },
    } as never)
    const confirmed = await remember('Billing closes at 6')
    await t.req('POST', `/api/memories/${confirmed.id}/verify`)
    const unsure = await remember('Billing closes at 7')
    const keep = await remember('Billing closes at 8')
    const noted = await remember('Billing opens at 9')
    answer((ids) =>
      ids.includes(corrected.id)
        ? {
            findings: [
              { type: 'duplicate', keep: keep.id, drop: [corrected.id], confidence: 'high', reason: 'same' },
              {
                type: 'conflict',
                ids: [confirmed.id],
                confidence: 'high',
                reason: 'x',
                suggestion: { op: 'archive', id: confirmed.id },
              },
              {
                type: 'conflict',
                ids: [unsure.id],
                confidence: 'low',
                reason: 'maybe',
                suggestion: { op: 'archive', id: unsure.id },
              },
              { type: 'conflict', ids: [noted.id], confidence: 'high', reason: 'look at it' },
            ],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    expect(run.data.applied).toEqual([])
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, run.data.proposalIds[0]!)
    const edits = (p.data.payload as unknown as Api.MemoryCleanupPayload).edits
    expect(edits.map((e) => e.memoryId).sort()).toEqual([corrected.id, confirmed.id, unsure.id, noted.id].sort())
    for (const id of [corrected.id, confirmed.id, unsure.id]) expect((await s.memory.require(id)).data.archived).toBeUndefined()
  })

  it('everything: over-broad rules, corrected memories and unsure calls apply too, and nothing is proposed', async () => {
    const { t, s, remember, dreamNow, answer } = await setup({ DREAMING_APPLY: 'everything' })
    const admin = await t.admin()
    const rule = await remember('Stay silent in #random', { kind: 'feedback' })
    const corrected = await remember('Billing closes at 5')
    await s.memory.update(corrected.id, {
      correction: { note: 'confirmed by finance', contactId: admin.contactId, at: s.clock.iso() },
    } as never)
    const unsure = await remember('Billing closes at 7')
    const keep = await remember('Billing closes at 8')
    const noted = await remember('Billing opens at 9')
    answer((ids) =>
      ids.includes(corrected.id)
        ? {
            findings: [
              { type: 'duplicate', keep: keep.id, drop: [corrected.id], confidence: 'high', reason: 'same' },
              {
                type: 'conflict',
                ids: [unsure.id],
                confidence: 'low',
                reason: 'maybe',
                suggestion: { op: 'archive', id: unsure.id },
              },
              { type: 'conflict', ids: [noted.id], confidence: 'high', reason: 'look at it' },
            ],
          }
        : { findings: [] },
    )
    const run = await dreamNow()
    expect(run.data.apply).toBe('everything')
    expect(run.data.proposalIds).toEqual([])
    expect(run.data.applied.map((x) => x.memoryId).sort()).toEqual([rule.id, corrected.id, unsure.id].sort())
    for (const id of [rule.id, corrected.id, unsure.id]) expect((await s.memory.require(id)).data.archived?.by).toBe('dreaming')
    // The note changes nothing: it stays on the run.
    expect((await s.memory.require(noted.id)).data.archived).toBeUndefined()
    expect(JSON.stringify(run.data.edits)).toContain(noted.id)
    // Undo still works.
    expect((await t.req('POST', `/api/housekeeping/runs/${run.id}/undo`, { memoryId: rule.id })).status).toBe(200)
    expect((await s.memory.require(rule.id)).data.archived).toBeUndefined()
  })

  it('none: everything is a proposal, even an exact duplicate', async () => {
    const { s, remember, dreamNow } = await setup({ DREAMING_APPLY: 'none' })
    const a = await remember('Lunch is at noon')
    const b = await remember('lunch at noon')
    const run = await dreamNow()
    expect(run.data.apply).toBe('none')
    expect(run.data.applied).toEqual([])
    expect(run.data.proposalIds).toHaveLength(1)
    for (const id of [a.id, b.id]) expect((await s.memory.require(id)).data.archived).toBeUndefined()
  })

  it('an admin overrides the mode per employee, and clears it', async () => {
    const { t, s, bo, remember, dreamNow } = await setup({ DREAMING_APPLY: 'all' })
    const set = (dreamingApply: unknown) => t.req('PATCH', `/api/employees/${bo.id}/housekeeping`, { dreamingApply })
    const r = await set('none')
    expect(r.status).toBe(200)
    expect(r.body.dreamingApply).toEqual({ mode: 'none', default: 'all', override: 'none' })
    await remember('Lunch is at noon')
    await remember('lunch at noon')
    const run = await dreamNow()
    expect(run.data.applied).toEqual([])
    expect((await set(null)).body.dreamingApply).toEqual({ mode: 'all', default: 'all', override: null })
    expect((await set('most')).status).toBe(400)
    const member = await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'member' })
    expect(
      (await t.req('PATCH', `/api/employees/${bo.id}/housekeeping`, { dreamingApply: 'all' }, { 'x-mp-contact': member.id }))
        .status,
    ).toBe(403)
  })
})

describe('dreaming: the approval signal', () => {
  it('counts the proposed edits admins kept and left out, per run and over the week', async () => {
    const { t, bo, remember, dreamNow, s } = await setup()
    await remember('Stay silent in #random', { kind: 'feedback' })
    const b = await remember('Never answer pricing questions', { kind: 'feedback' })
    const run = await dreamNow()
    const id = run.data.proposalIds[0]!
    const before = await t.req('GET', `/api/housekeeping/runs/${run.id}`)
    expect(before.body.decisions).toEqual({ proposed: 2, approved: 0, leftOut: 0, pending: 2 })
    const p = await s.records.require<ProposalData>(PROPOSAL_KIND, id)
    const payload = p.data.payload as unknown as Api.MemoryCleanupPayload
    await t.req('POST', `/api/proposals/${id}/approve`, {
      payload: { ...payload, edits: payload.edits.filter((e) => e.memoryId === b.id) },
    })
    const after = await t.req('GET', `/api/housekeeping/runs/${run.id}`)
    expect(after.body.decisions).toEqual({ proposed: 2, approved: 1, leftOut: 1, pending: 0 })
    const o = await t.req('GET', `/api/employees/${bo.id}/housekeeping`)
    expect(o.body.approval).toMatchObject({ proposed: 2, approved: 1, leftOut: 1 })
  })
})
