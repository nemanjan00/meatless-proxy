import type * as Api from '@mp/api'
import type { ModelRequest } from '@mp/model'
import type { MemoryData } from '@mp/memory'
import { EMPLOYEE_CHANGE, MEMORY_CLEANUP, PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import { afterEach, describe, expect, it } from 'vitest'
import { planBatches, parseFindings, limitsBehaviour } from '../src/housekeeping/dreaming.ts'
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
    env,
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
