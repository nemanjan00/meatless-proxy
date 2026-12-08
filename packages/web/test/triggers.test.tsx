import type { TriggerFlow, TriggerStats } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { parseFilterLines } from '../src/components/new-trigger-dialog.tsx'
import { createMockDataLayer, mockId } from '../src/mock/index.ts'
import { buildMatch, choiceFor, matchesEvent, seenScopes, sourceChoice, suggestName } from '../src/lib/trigger-catalogue.ts'
import { TRAFFIC_TRIGGERS } from '../src/mock/traffic.ts'
import {
  DEFAULT_VIEW,
  describeFilters,
  filterTriggers,
  flowGraph,
  globMatch,
  patchView,
  readView,
  writeView,
} from '../src/lib/trigger-explore.ts'

const NOW = Date.UTC(2026, 10, 18, 14, 20)

let where = ''
function Where() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  return null
}

function renderAt(path: string) {
  const data = createMockDataLayer({ now: NOW, traffic: true })
  render(
    <MemoryRouter initialEntries={[path]}>
      <Where />
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}
const params = () => new URLSearchParams(where.split('?')[1] ?? '')

const stat = (id: string, name: string, source: string, type: string, extra: Partial<TriggerStats> = {}): TriggerStats => ({
  trigger: {
    kind: 'trigger',
    id,
    version: 1,
    key: null,
    createdAt: '',
    updatedAt: '',
    data: { name, employeeId: 'emp_a', source, type, contextId: 'ses_c', enabled: true, filters: { 'payload.team': 'PAY' } },
  },
  context: { id: 'ses_c', title: 'Billing intake', slug: 'intake' },
  employee: { id: 'emp_a', name: 'Billing Bot' },
  fires: 0,
  lastFiredAt: null,
  recentEvents: [],
  ...extra,
})

describe('trigger view state', () => {
  it('reads and writes the URL, leaving defaults out and other parameters alone', () => {
    expect(readView(new URLSearchParams())).toEqual(DEFAULT_VIEW)
    const v = readView(
      new URLSearchParams('range=30d&source=mcp:slack&type=message.posted&outcome=nowhere&page=2&flow=0&sub=all&x=1'),
    )
    expect(v).toMatchObject({
      range: '30d',
      source: 'mcp:slack',
      type: 'message.posted',
      outcome: 'nowhere',
      page: 2,
      flow: false,
      sub: 'all',
    })
    const out = writeView(v, new URLSearchParams('x=1&range=7d'))
    expect(out.get('x')).toBe('1')
    expect(readView(out)).toEqual(v)
    expect(writeView(DEFAULT_VIEW).toString()).toBe('')
    // Junk falls back to the defaults.
    expect(readView(new URLSearchParams('range=1y&outcome=maybe&page=-3'))).toMatchObject({
      range: '7d',
      outcome: 'unmatched',
      page: 0,
    })
  })

  it('goes back to the first page when a filter changes, and drops the type with its source', () => {
    const v = { ...DEFAULT_VIEW, source: 'mcp:slack', type: 'message.posted', page: 3, spage: 2 }
    expect(patchView(v, { q: 'lunch' })).toMatchObject({ page: 0, spage: 2, type: 'message.posted' })
    expect(patchView(v, { source: 'mcp:gitlab' })).toMatchObject({ type: '', page: 0 })
    expect(patchView(v, { sys: 'slack' })).toMatchObject({ spage: 0, page: 3 })
    expect(patchView(v, { page: 4 })).toMatchObject({ page: 4 })
  })

  it('filters triggers by search, source and type globs, context and enabled', () => {
    const stats = [
      stat('t1', 'New PAY task', 'mcp:linear', 'task.*'),
      stat('t2', 'Lunch thread', 'mcp:slack', 'message.posted', { context: null }),
      stat('t3', 'Everything', '*', '*'),
    ]
    stats[2]!.trigger.data.enabled = false
    const keep = (v: Partial<typeof DEFAULT_VIEW>) => filterTriggers(stats, { ...DEFAULT_VIEW, ...v }).map((s) => s.trigger.id)
    expect(keep({})).toEqual(['t1', 't2', 't3'])
    expect(keep({ source: 'mcp:linear', type: 'task.assigned' })).toEqual(['t1', 't3'])
    expect(keep({ q: 'lunch' })).toEqual(['t2'])
    expect(keep({ q: 'billing intake' })).toEqual(['t1', 't3'])
    expect(keep({ context: 'ses_c' })).toEqual(['t1', 't3'])
    expect(keep({ enabled: true })).toEqual(['t1', 't2'])
    expect(globMatch('task.*', 'task.assigned')).toBe(true)
    expect(globMatch('task.*', 'issue.updated')).toBe(false)
  })

  it('says filters in words', () => {
    expect(describeFilters({ 'payload.team': 'PAY', 'payload.thread': null, 'payload.labels': ['bug', 'p1'], n: 2 })).toEqual([
      'team is PAY',
      'thread is empty',
      'labels is one of bug, p1',
      'n is 2',
    ])
    expect(parseFilterLines('payload.team = PAY\n\npayload.n=2\nnot a filter')).toEqual({
      where: { 'payload.team': 'PAY', 'payload.n': 2 },
      bad: ['not a filter'],
    })
  })

  it('builds the flow graph: busiest sources plus every linked one, weighted edges, contexts', () => {
    const flow = {
      sources: [
        {
          source: 'mcp:slack',
          type: 'message.posted',
          events: 90,
          matched: 30,
          unmatched: 5,
          nowhere: 55,
          pending: 0,
          triggered: 4,
          lastAt: null,
        },
        {
          source: 'mcp:slack',
          type: 'reaction.added',
          events: 50,
          matched: 20,
          unmatched: 0,
          nowhere: 30,
          pending: 0,
          triggered: 0,
          lastAt: null,
        },
        {
          source: 'mcp:linear',
          type: 'task.assigned',
          events: 3,
          matched: 3,
          unmatched: 0,
          nowhere: 0,
          pending: 0,
          triggered: 3,
          lastAt: null,
        },
      ],
      edges: [
        { source: 'mcp:linear', type: 'task.assigned', triggerId: 't1', count: 3 },
        { source: 'mcp:slack', type: 'message.posted', triggerId: 'gone', count: 4 },
      ],
      triggers: [{ triggerId: 't1', fires: 3, lastAt: null, series: [] }],
    } as unknown as TriggerFlow
    const g = flowGraph(flow, [stat('t1', 'New PAY task', 'mcp:linear', 'task.*')], 1)
    expect(g.sources.map((s) => s.id)).toEqual(['src:mcp:slack|message.posted', 'src:mcp:linear|task.assigned'])
    expect(g.hiddenSources).toBe(1)
    expect(g.edges.map((e) => [e.from, e.to, e.count])).toEqual([
      ['src:mcp:linear|task.assigned', 'trg:t1', 3],
      ['trg:t1', 'ctx:ses_c', 3],
    ])
    expect(g.contexts).toMatchObject([{ sessionId: 'ses_c', count: 3 }])
  })
})

describe('the mock triggers API', () => {
  it('counts a busy month and pages subscriptions by session', async () => {
    const { api } = createMockDataLayer({ now: NOW, traffic: true })
    const flow = await api.triggerFlow({ range: '30d' })
    expect(flow.totals.events).toBeGreaterThan(2000)
    expect(flow.totals.events).toBe(flow.totals.matched + flow.totals.unmatched + flow.totals.nowhere + flow.totals.pending)
    expect(flow.sources[0]).toMatchObject({ source: 'mcp:slack', type: 'message.posted' })
    expect(flow.triggers.find((t) => t.triggerId === TRAFFIC_TRIGGERS.supportRequests)!.fires).toBeGreaterThan(10)
    const day = await api.triggerFlow({ range: '24h', source: 'mcp:gitlab' })
    expect(day.buckets).toHaveLength(24)
    expect(day.sources.every((s) => s.source === 'mcp:gitlab')).toBe(true)

    const fired = await api.listEvents({ triggerId: TRAFFIC_TRIGGERS.pipelines, limit: 5 })
    expect(fired.items.every((e) => e.data.type === 'pipeline.failed')).toBe(true)
    const since = flow.since
    expect((await api.listEvents({ routed: 'nowhere', since, limit: 1 })).total).toBe(flow.totals.nowhere)
    expect((await api.listEvents({ routed: 'unmatched', since, limit: 1 })).total).toBe(flow.totals.unmatched)

    const sum = await api.subscriptionSummary({ system: 'slack', limit: 5 })
    expect(sum.sessions.items).toHaveLength(5)
    expect(sum.total).toBeGreaterThan(100)
    const ids = sum.sessions.items.map((g) => g.sessionId)
    const subs = await api.subscriptions({ sessionIds: ids.join(','), system: 'slack' })
    expect(new Set(subs.map((s) => s.data.sessionId))).toEqual(new Set(ids))
    expect(subs.every((s) => s.data.subject.system === 'slack')).toBe(true)
  })
})

describe('Triggers page', () => {
  it('shows the summary, the table, the flow, unmatched events and grouped subscriptions', async () => {
    renderAt('/triggers')
    const summary = await screen.findByTestId('trigger-summary')
    expect(within(summary).getByTestId('stat-unmatched')).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(screen.getAllByTestId('trigger-row').length).toBeGreaterThan(8))
    expect(within(screen.getByTestId('trigger-map')).getByText('Slack #support-requests')).toBeInTheDocument()
    await waitFor(() => expect(within(screen.getByTestId('unmatched')).getAllByTestId('event-row').length).toBe(25))
    expect(screen.getByTestId('events-pager')).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByTestId('subscription-group').length).toBe(20))
    expect(screen.getByTestId('unmatched-kinds')).toBeInTheDocument()
  })

  it('selects a trigger into the URL and shows its rule, chart and matched events', async () => {
    renderAt('/triggers')
    const rows = await screen.findAllByTestId('trigger-row')
    const row = rows.find((r) => within(r).queryByText('Failed pipeline on main'))!
    fireEvent.click(row)
    const detail = await screen.findByTestId('trigger-detail')
    expect(params().get('trigger')).toBe(TRAFFIC_TRIGGERS.pipelines)
    expect(row).toHaveAttribute('aria-selected', 'true')
    expect(within(screen.getByTestId('trigger-rule')).getByText('ref is main')).toBeInTheDocument()
    await waitFor(() => expect(within(screen.getByTestId('trigger-events')).getAllByRole('link').length).toBeGreaterThan(0))
    expect(within(screen.getByTestId('trigger-events')).getAllByRole('link')[0]!.getAttribute('href')).toMatch(/^\/lineage\/evt_/)
    fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('trigger-detail')).toBeNull())
    expect(params().get('trigger')).toBeNull()
  })

  it('opens a shared view: range, source, type and which events, and filters from the summary and the flow', async () => {
    renderAt(`/triggers?range=30d&source=mcp%3Agitlab&type=pipeline.failed&outcome=matched&trigger=${mockId('trg', 10)}`)
    await screen.findByTestId('trigger-detail')
    // The filters, the tabs and the rows each fill in from their own query: wait for each.
    expect(await screen.findByRole('button', { name: '30d' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Source' })).toHaveTextContent('GitLab'))
    expect(await screen.findByRole('tab', { name: /Matched a rule/ })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(screen.getAllByTestId('trigger-row')).toHaveLength(1))

    fireEvent.click(screen.getByTestId('stat-nowhere'))
    expect(params().get('outcome')).toBe('nowhere')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(params().get('source')).toBeNull()
    await waitFor(() => expect(screen.getAllByTestId('trigger-row').length).toBeGreaterThan(8))
    // A source node filters by its source and type. The flow reloads without the filters: wait for its busiest source.
    await waitFor(() => expect(within(screen.getByTestId('flow-sources')).getAllByRole('button')[0]).toHaveTextContent('Slack'))
    fireEvent.click(within(screen.getByTestId('flow-sources')).getAllByRole('button')[0]!)
    expect(params().get('source')).toBe('mcp:slack')
    expect(params().get('type')).toBe('message.posted')
    fireEvent.click(screen.getByTestId('stat-24h'))
    expect(params().get('range')).toBe('24h')
  })

  it('creates a trigger for an unmatched source and type (admins)', async () => {
    const data = renderAt('/triggers?source=webhook&type=build.finished')
    const kinds = await screen.findByTestId('unmatched-kinds')
    fireEvent.click(within(kinds).getByRole('button', { name: /trigger/ }))
    const dialog = await screen.findByTestId('new-trigger-dialog')
    expect((within(dialog).getByLabelText(/^Source/) as HTMLInputElement).value).toBe('webhook')
    expect((within(dialog).getByLabelText(/^Event type/) as HTMLInputElement).value).toBe('build.finished')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }))
    fireEvent.change(within(dialog).getByLabelText(/Filters/), { target: { value: 'payload.branch = main' } })
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Builds on main' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add trigger' }))
    await waitFor(() => expect(screen.queryByTestId('new-trigger-dialog')).toBeNull())
    const all = await data.api.triggers()
    const made = all.find((t) => t.trigger.data.source === 'webhook')!
    expect(made.trigger.data).toMatchObject({ type: 'build.finished', filters: { 'payload.branch': 'main' }, enabled: true })
    await waitFor(() => expect(params().get('trigger')).toBe(made.trigger.id))
  })

  it('explains empty sections', async () => {
    renderAt('/triggers?sq=nothing-like-this&q=nothing-like-this')
    expect(await screen.findByText('No trigger matches these filters.')).toBeInTheDocument()
    expect(await screen.findByText('No subscriptions match these filters.')).toBeInTheDocument()
  })
})

describe('the trigger builder', () => {
  it('turns choices in words into a match, and reads a draft back', () => {
    expect(buildMatch('integration:slack', 'message.posted', { kind: 'slack-channel', value: 'C0TEST0002' })).toEqual({
      source: 'integration:slack',
      type: 'message.posted',
      where: { 'payload.channel': 'C0TEST0002' },
    })
    expect(buildMatch('integration:slack', 'message.posted', { kind: 'slack-channel', value: '#deploys' }).where).toEqual({
      'payload.channel_name': 'deploys',
    })
    expect(buildMatch('integration:gitlab', 'issue.*', { kind: 'person', value: '@ana' })).toMatchObject({
      filter: { 'payload.assignees': 'ana' },
    })
    expect(
      buildMatch('integration:linear', 'issue.created', { kind: 'linear-team', value: 'pay' }, { 'payload.priority': 1 }).where,
    ).toEqual({ 'payload.team': 'PAY', 'payload.priority': 1 })
    // An empty optional scope adds nothing.
    expect(buildMatch('chat', 'message.posted', { kind: 'chat-channel', value: ' ' })).toEqual({
      source: 'chat',
      type: 'message.posted',
    })
    expect(choiceFor('mcp:gitlab', 'pipeline.failed')).toEqual({ source: 'gitlab', event: 'pipeline' })
    expect(choiceFor('webhook', 'build.finished')).toBeNull()
    expect(suggestName(sourceChoice('slack'), sourceChoice('slack')!.events[0], { value: 'C1', label: '#deploys' })).toBe(
      'Slack: a message is posted in #deploys',
    )
    expect(suggestName(sourceChoice('gitlab'), sourceChoice('gitlab')!.events[4], null)).toBe('GitLab: a pipeline fails')
  })

  it('replays a match on past events: globs, where and an assignee among several', () => {
    const ev = (source: string, type: string, payload: Record<string, unknown>) =>
      ({ id: 'evt_x', data: { source, type, payload, receivedAt: '' } }) as never
    const m = buildMatch('integration:gitlab', 'issue.*', { kind: 'person', value: 'ana' })
    expect(matchesEvent(m, ev('integration:gitlab', 'issue.opened', { assignees: ['bo', 'ana'] }))).toBe(true)
    expect(matchesEvent(m, ev('integration:gitlab', 'issue.opened', { assignees: ['bo'] }))).toBe(false)
    expect(matchesEvent(m, ev('integration:gitlab', 'merge_request.opened', { assignees: ['ana'] }))).toBe(false)
    const ch = buildMatch('mcp:slack', 'message.posted', { kind: 'slack-channel', value: 'C0TEST0002' })
    expect(matchesEvent(ch, ev('mcp:slack', 'message.posted', { channel: 'C0TEST0002' }))).toBe(true)
    expect(matchesEvent(ch, ev('mcp:slack', 'message.posted', { channel: 'C0TEST0003' }))).toBe(false)
    expect(seenScopes('slack-channel', [ev('mcp:slack', 'message.posted', { channel: 'C1', channel_name: 'deploys' })])).toEqual([
      { value: 'C1', label: '#deploys' },
    ])
  })

  it('builds a trigger from pickers in words, previews the last week, and keeps the raw match under Advanced', async () => {
    renderAt('/triggers')
    await screen.findByTestId('trigger-table')
    fireEvent.click(screen.getAllByRole('button', { name: /New trigger/ })[0]!)
    const dialog = await screen.findByTestId('new-trigger-dialog')
    expect(within(dialog).getByRole('combobox', { name: 'Where from' })).toBeInTheDocument()
    expect(within(dialog).getByRole('combobox', { name: 'What happens' })).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Source')).toBeNull()
    expect(await within(dialog).findByTestId('trigger-preview')).toHaveTextContent(/last 7 days/)
    fireEvent.click(within(dialog).getByRole('radio', { name: 'A separate session each time' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add trigger' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Pick the/)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }))
    expect(within(dialog).getByTestId('trigger-raw-match')).toHaveTextContent(/source .* · type /)
  })
})
