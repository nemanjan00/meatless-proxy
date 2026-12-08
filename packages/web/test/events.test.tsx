import type { ApiEvent, EventDetail } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import {
  DEFAULT_VIEW,
  eventOutcome,
  eventText,
  explainRouting,
  isFiltered,
  listQuery,
  PAGE_SIZE,
  patchView,
  readView,
  redactPayload,
  summaryQuery,
  typeCounts,
  writeView,
} from '../src/lib/event-explore.ts'
import { createMockDataLayer } from '../src/mock/index.ts'

const NOW = Date.UTC(2026, 10, 18, 14, 20)

let where = ''
function Where() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  return null
}

function renderAt(path: string, prep?: (data: ReturnType<typeof createMockDataLayer>) => void) {
  const data = createMockDataLayer({ now: NOW, traffic: true })
  prep?.(data)
  render(
    <MemoryRouter initialEntries={[path]}>
      <Where />
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}
const params = () => new URLSearchParams(where.split('?')[1] ?? '')

const ev = (data: Partial<ApiEvent['data']> & Record<string, unknown>, id = 'evt_1'): ApiEvent => ({
  kind: 'event',
  id,
  version: 1,
  key: null,
  createdAt: '',
  updatedAt: '',
  data: {
    source: 'mcp:slack',
    type: 'message.posted',
    dedupeKey: 'k',
    payload: null,
    receivedAt: '2026-11-18T14:00:00Z',
    routed: true,
    ...data,
  },
})

const routing = (deliveries: Record<string, unknown>[], triggerIds: string[] = []) => ({
  at: '2026-11-18T14:00:01Z',
  deliveries,
  triggerIds,
  subscriptionIds: [],
})

describe('event view state', () => {
  it('reads and writes the URL, leaving defaults out and other parameters alone', () => {
    expect(readView(new URLSearchParams())).toEqual(DEFAULT_VIEW)
    expect(writeView(DEFAULT_VIEW).toString()).toBe('')
    const v = {
      ...DEFAULT_VIEW,
      range: '24h' as const,
      outcome: 'trigger' as const,
      source: 'mcp:slack',
      type: 'message.posted',
      employee: 'emp_1',
      q: 'lunch',
      subject: 'slack:C0TEST0001/1.2',
      at: '2026-11-18T13:00:00.000Z',
      group: true,
      busy: true,
      noise: true,
      event: 'evt_9',
      page: 3,
    }
    const out = writeView(v, new URLSearchParams('assistant=1&range=30d'))
    expect(out.get('assistant')).toBe('1')
    expect(out.get('group')).toBe('thread')
    expect(out.get('sort')).toBe('busy')
    expect(readView(out)).toEqual(v)
    // Nonsense falls back to the defaults.
    expect(readView(new URLSearchParams('range=1y&outcome=maybe&at=yesterday&page=-2'))).toEqual(DEFAULT_VIEW)
  })

  it('goes back to the first page on a new filter, and drops the bucket with a new range', () => {
    const v = { ...DEFAULT_VIEW, page: 4, at: '2026-11-18T13:00:00.000Z', source: 'mcp:slack', type: 'reaction.added' }
    expect(patchView(v, { outcome: 'nowhere' })).toMatchObject({ page: 0, at: v.at })
    expect(patchView(v, { page: 5 }).page).toBe(5)
    expect(patchView(v, { event: 'evt_1' }).page).toBe(4)
    expect(patchView(v, { range: '30d' })).toMatchObject({ at: '', page: 0 })
    expect(patchView(v, { source: 'mcp:gitlab' }).type).toBe('')
    expect(isFiltered(DEFAULT_VIEW)).toBe(false)
    expect(isFiltered({ ...DEFAULT_VIEW, group: true, noise: true, range: '30d' })).toBe(false)
    expect(isFiltered({ ...DEFAULT_VIEW, outcome: 'pending' })).toBe(true)
  })

  it('makes the list and summary queries', () => {
    const since = '2026-11-11T14:20:00.000Z'
    expect(listQuery(DEFAULT_VIEW, since)).toEqual({ since, noise: 'hide', limit: PAGE_SIZE, offset: 0 })
    expect(listQuery({ ...DEFAULT_VIEW, outcome: 'pending', page: 2 }, since)).toEqual({
      routed: 'false',
      noise: 'hide',
      limit: PAGE_SIZE,
      offset: 2 * PAGE_SIZE,
    })
    // A thread shows everything in it; asking for noise shows it; a bucket is its hour (a day over 30 days).
    expect(listQuery({ ...DEFAULT_VIEW, subject: 'slack:C1/2' }, since).noise).toBeUndefined()
    expect(listQuery({ ...DEFAULT_VIEW, noise: true }, since).noise).toBeUndefined()
    expect(listQuery({ ...DEFAULT_VIEW, at: '2026-11-18T13:00:00.000Z' }, since)).toMatchObject({
      since: '2026-11-18T13:00:00.000Z',
      until: '2026-11-18T14:00:00.000Z',
    })
    expect(listQuery({ ...DEFAULT_VIEW, range: '30d', at: '2026-11-18T00:00:00.000Z' }, since).until).toBe(
      '2026-11-19T00:00:00.000Z',
    )
    expect(listQuery({ ...DEFAULT_VIEW, busy: true }, since).sort).toBeUndefined()
    expect(listQuery({ ...DEFAULT_VIEW, group: true, busy: true }, since).sort).toBe('count')
    expect(listQuery({ ...DEFAULT_VIEW, outcome: 'unmatched', employee: 'emp_1' }, since)).toMatchObject({
      routed: 'unmatched',
      employeeId: 'emp_1',
    })
    // The summary counts every outcome and the whole range.
    expect(summaryQuery({ ...DEFAULT_VIEW, outcome: 'trigger', at: 'x', source: 'chat', q: 'lunch' })).toEqual({
      range: '7d',
      source: 'chat',
      q: 'lunch',
    })
  })
})

describe('one event', () => {
  it('tells outcomes apart from stored routing, and from older servers’ fields', () => {
    expect(eventOutcome(ev({ routed: false }))).toBe('pending')
    expect(eventOutcome(ev({ routing: routing([]) }))).toBe('nowhere')
    expect(eventOutcome(ev({ routing: routing([{ reason: 'fallback', sessionId: 's' }]) }))).toBe('unmatched')
    expect(eventOutcome(ev({ routing: routing([{ reason: 'trigger', sessionId: 's', triggerId: 't' }], ['t']) }))).toBe('trigger')
    expect(eventOutcome(ev({ routing: routing([{ reason: 'subscription', sessionId: 's' }]) }))).toBe('session')
    expect(eventOutcome(ev({ matched: ['trigger'], deliveries: 1 }))).toBe('trigger')
    expect(eventOutcome(ev({ matched: ['subscription'], deliveries: 1 }))).toBe('session')
    expect(eventOutcome(ev({ matched: [], deliveries: 0 }))).toBe('nowhere')
    expect(eventOutcome(ev({ matched: ['fallback'], deliveries: 1 }))).toBe('unmatched')
  })

  it('finds the text, and hides secret-looking values in the payload', () => {
    expect(eventText(ev({ payload: { text: 'lunch anyone?' } }))).toBe('lunch anyone?')
    expect(eventText(ev({ payload: { reaction: 'eyes' } }))).toBe(':eyes:')
    expect(eventText(ev({ payload: null, subject: { system: 'linear', ref: 'PAY-1', title: 'Refund stuck' } }))).toBe(
      'Refund stuck',
    )
    expect(eventText(ev({ payload: null }))).toBeUndefined()
    expect(
      redactPayload({
        text: 'hi',
        api_token: 'abc',
        nested: { Authorization: 'Bearer x', list: ['sk-test-123', 'fine'] },
        password: '',
      }),
    ).toEqual({
      text: 'hi',
      api_token: '[redacted]',
      nested: { Authorization: '[redacted]', list: ['[redacted]', 'fine'] },
      password: '',
    })
    expect(
      typeCounts([
        { type: 'message.posted', count: 30 },
        { type: 'reaction.added', count: 12 },
        { type: 'message.edited', count: 1 },
      ]),
    ).toBe('31 messages · 12 reactions')
  })

  it('explains where an event went, in words', () => {
    const delivery = (data: Record<string, unknown>) => ({
      kind: 'delivery',
      id: 'd',
      version: 1,
      key: null,
      createdAt: '',
      updatedAt: '',
      data: { eventId: 'evt_1', expectedToAct: true, inbox: false, ...data },
    })
    const names = {
      sessions: { ses_a: { title: 'Lunch thread', employee: { id: 'emp_1', name: 'Billing Bot' } } },
      triggers: { trg_1: { name: 'Lunch requests', source: 'mcp:slack', type: 'message.posted' } },
      subscriptions: { sub_1: { subject: 'slack:C0TEST0001/1.2' } },
    }
    const fired: EventDetail = {
      event: ev({
        subject: { system: 'slack', ref: 'C0TEST0001/1.2' },
        routing: routing([{ reason: 'trigger', triggerId: 'trg_1', sessionId: 'ses_a', fork: true }], ['trg_1']),
      }),
      deliveries: [
        delivery({ sessionId: 'ses_a', rule: 'trigger', triggerId: 'trg_1', runId: 'run_1', outcome: 'started' }),
      ] as never,
      runs: [],
      names,
    }
    const why = explainRouting(fired)
    expect(why.summary).toMatch(/trigger’s rule matched/)
    expect(why.lines).toEqual([
      {
        text: 'Trigger “Lunch requests” (Slack · Message posted) matched and started a separate session for it from its session',
        sessionId: 'ses_a',
        sessionTitle: 'Lunch thread',
        runId: 'run_1',
        did: 'started a run',
      },
    ])
    const followed = explainRouting({
      ...fired,
      event: ev({
        subject: { system: 'slack', ref: 'C0TEST0001/1.2' },
        routing: routing([{ reason: 'subscription', sessionId: 'ses_a' }]),
      }),
      deliveries: [
        delivery({ sessionId: 'ses_a', rule: 'subscription', subscriptionId: 'sub_1', inbox: true, outcome: 'inbox' }),
      ] as never,
    })
    expect(followed.summary).toMatch(/follows this thread/)
    expect(followed.lines[0]).toMatchObject({
      text: 'The session follows slack:C0TEST0001/1.2',
      did: 'went to the inbox of its run',
    })
    const nobody = (data: Record<string, unknown>) =>
      explainRouting({ event: ev({ routing: routing([]), ...data }), deliveries: [], runs: [] }).summary
    expect(nobody({ type: 'reaction.added', subject: { system: 'slack', ref: 'C1/2' } })).toMatch(
      /reaction in a thread no session follows/,
    )
    expect(nobody({ who: { type: 'employee', name: 'Billing Bot' } })).toMatch(/own message/)
    expect(nobody({ who: { type: 'bot', name: 'B0TEST0001' } })).toMatch(/bot’s message/)
    expect(nobody({ payload: { plainConversation: true } })).toMatch(/People talking among themselves/)
    expect(explainRouting({ event: ev({}), deliveries: [], runs: [] }).summary).toMatch(/before routing was recorded/)
    expect(explainRouting({ event: ev({ routed: false }), deliveries: [], runs: [] }).summary).toMatch(/Not routed yet/)
  })
})

describe('mock events API (dev:mock traffic)', () => {
  it('counts like it lists: outcomes, noise, groups and filters agree', async () => {
    const { api } = createMockDataLayer({ now: NOW, traffic: true })
    const s = await api.eventSummary({ range: '7d' })
    const t = s.totals
    expect(t.events).toBeGreaterThan(1000)
    expect(t.events).toBe(t.session + t.trigger + t.unmatched + t.nowhere + t.pending)
    expect(s.series.reduce((n, x) => n + x.counts.reduce((a, b) => a + b, 0), 0)).toBe(t.events)
    expect(s.series.length).toBeLessThanOrEqual(5)
    const since = s.since
    const total = async (q: Parameters<typeof api.listEvents>[0]) => (await api.listEvents({ since, limit: 1, ...q })).total
    expect(await total({})).toBe(t.events)
    expect(await total({ routed: 'trigger' })).toBe(t.trigger)
    expect(await total({ routed: 'session' })).toBe(t.session)
    expect(await total({ routed: 'nowhere' })).toBe(t.nowhere)
    expect(await total({ noise: 'hide' })).toBe(t.events - s.noise.events)
    expect(await total({ routed: 'session', noise: 'hide' })).toBe(t.session - s.noise.session)

    // Each listed event says who sent it and who took it.
    const page = await api.listEvents({ since, routed: 'trigger', limit: 5 })
    expect(page.items.every((e) => e.data.handledBy?.[0]?.employee)).toBe(true)
    expect(
      (await api.listEvents({ since, source: 'mcp:slack', type: 'message.posted', limit: 20 })).items.some((e) => e.data.who),
    ).toBe(true)

    // Groups hold every event once; the busiest Slack threads have dozens.
    const groups = await api.eventGroups({ since, limit: 10, sort: 'count' })
    expect(groups.events).toBe(t.events)
    expect(groups.items[0]!.count).toBeGreaterThanOrEqual(groups.items[1]!.count)
    const busiest = groups.items.find((g) => g.subjectKey?.startsWith('slack:'))!
    expect(busiest.count).toBeGreaterThan(20)
    expect(await total({ subject: busiest.subjectKey! })).toBe(busiest.count)
    expect(busiest.latest?.data.subject?.system).toBe('slack')
  })
})

// The page loads lazily and the mock counts a month of traffic: give it time.
const slow = { timeout: 8000 }

describe('Events page', () => {
  it('shows the summary, the chart and a page of events, and filters by outcome from the strip', async () => {
    renderAt('/events')
    await waitFor(() => expect(screen.getAllByTestId('event-row').length).toBe(PAGE_SIZE), slow)
    expect(screen.getByTestId('event-summary')).toBeTruthy()
    expect(screen.getByTestId('event-volume')).toBeTruthy()
    expect(screen.getByTestId('event-pager')).toBeTruthy()
    // Noise is hidden by default, and says how much.
    expect(screen.getByTestId('noise-toggle').textContent).toMatch(/noise hidden/)

    fireEvent.click(screen.getByTestId('stat-trigger'))
    await waitFor(() => expect(params().get('outcome')).toBe('trigger'))
    await waitFor(() =>
      expect(screen.getAllByTestId('event-row').every((r) => within(r).queryByLabelText('Fired a trigger'))).toBe(true),
    )
    // Clicking it again lets go.
    fireEvent.click(screen.getByTestId('stat-trigger'))
    await waitFor(() => expect(params().get('outcome')).toBeNull())

    fireEvent.click(screen.getByTestId('noise-toggle'))
    await waitFor(() => expect(params().get('noise')).toBe('1'))
  }, 30_000)

  it('opens an event in the panel, explains it, moves with j and k, and closes with Escape', async () => {
    renderAt('/events?outcome=trigger')
    await waitFor(() => expect(screen.getAllByTestId('event-row').length).toBeGreaterThan(2), slow)
    const rows = screen.getAllByTestId('event-row')
    fireEvent.click(rows[0]!)
    await waitFor(() => expect(params().get('event')).toBe(rows[0]!.getAttribute('data-event-id')))
    const panel = await screen.findByTestId('event-detail')
    await waitFor(() => expect(within(panel).getByTestId('event-routing').textContent).toMatch(/Fired a trigger/))
    expect(within(panel).getAllByTestId('routing-line')[0]!.textContent).toMatch(/Trigger “/)
    expect(within(panel).getByRole('link', { name: 'Lineage' }).getAttribute('href')).toBe(
      `/lineage/${rows[0]!.getAttribute('data-event-id')}`,
    )
    fireEvent.click(within(panel).getByText('Payload'))
    expect(within(panel).getByTestId('event-payload').textContent).toMatch(/\{/)

    fireEvent.keyDown(window, { key: 'j' })
    await waitFor(() => expect(params().get('event')).toBe(rows[1]!.getAttribute('data-event-id')))
    fireEvent.keyDown(window, { key: 'k' })
    await waitFor(() => expect(params().get('event')).toBe(rows[0]!.getAttribute('data-event-id')))
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(params().get('event')).toBeNull())
    expect(screen.queryByTestId('event-detail')).toBeNull()
  }, 30_000)

  it('groups events by thread, opens a group, and narrows to one thread', async () => {
    renderAt('/events?group=thread&sort=busy&noise=1')
    await waitFor(() => expect(screen.getAllByTestId('event-group').length).toBeGreaterThan(5), slow)
    const first = screen.getAllByTestId('event-group')[0]!
    fireEvent.click(within(first).getAllByRole('button')[0]!)
    await waitFor(() => expect(within(first).getAllByTestId('event-row').length).toBe(20))
    fireEvent.click(within(first).getByText(/^All \d+ events of this/))
    await waitFor(() => expect(params().get('subject')).toBeTruthy())
    expect(params().get('group')).toBeNull()
    await waitFor(() => expect(screen.getAllByTestId('event-row').length).toBeGreaterThan(20))
    // One thread: its noise shows, and the filter is a chip that clears.
    expect(screen.getByTestId('list-bar').textContent).toMatch(/noise shown in a single thread/)
    fireEvent.click(screen.getByLabelText('Every subject'))
    await waitFor(() => expect(params().get('subject')).toBeNull())
  }, 30_000)

  it('narrows to a source from the filter bar and to an hour from the chart', async () => {
    renderAt('/events')
    await waitFor(() => expect(screen.getAllByTestId('event-row').length).toBe(PAGE_SIZE), slow)
    await userEvent.click(screen.getByRole('combobox', { name: 'Source' }))
    await userEvent.click(await screen.findByRole('option', { name: /^GitLab/ }))
    await waitFor(() => expect(params().get('source')).toBe('mcp:gitlab'))
    await waitFor(() => expect(screen.getAllByTestId('event-row').every((r) => within(r).queryByLabelText('GitLab'))).toBe(true))
    const bar = screen.getByTestId('event-volume').querySelectorAll('rect[role="button"]').item(150) as SVGRectElement
    fireEvent.click(bar)
    await waitFor(() => expect(params().get('at')).toBeTruthy())
    expect(screen.getByLabelText('The whole range')).toBeTruthy()
    fireEvent.click(screen.getAllByText('Clear filters')[0]!)
    await waitFor(() => expect(params().get('at')).toBeNull())
    expect(params().get('source')).toBeNull()
  }, 30_000)

  it('explains what events are when none came in, and says when filters match nothing', async () => {
    // A deployment with no events yet.
    renderAt('/events', (d) => d.api.db.records.get('event')?.clear())
    await waitFor(() => expect(screen.getByText(/Events are what Slack, GitLab, Linear/)).toBeTruthy(), slow)
    renderAt('/events?q=nothing-like-it-anywhere')
    await waitFor(() => expect(screen.getByText('No events match these filters.')).toBeTruthy(), slow)
  }, 30_000)
})
