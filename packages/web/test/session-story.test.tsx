import type { ApiEntry, Json, SessionListItem } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { pairToolResults, Timeline } from '../src/components/history.tsx'
import { planChat } from '../src/lib/chat-messages.ts'
import { FollowsList, followGroups } from '../src/pages/session-detail.tsx'
import { describeWork, errorLine, errorTitle, producedFiles, segmentHistory } from '../src/lib/history-steps.ts'
import { groupSessions } from '../src/lib/session-list.ts'
import { dayGroup, isBackground, statusSentence, statusText, wherePhrase } from '../src/lib/session-story.ts'
import { createMockDataLayer, SES } from '../src/mock/index.ts'

const NOW = Date.parse('2026-09-29T12:00:00.000Z')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

function renderAt(path: string) {
  const data = createMockDataLayer({ now: NOW })
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
}

describe('sessions in words', () => {
  it('says where the work came in', () => {
    expect(wherePhrase({ system: 'slack', channel: 'billing' }).text).toBe('in Slack #billing')
    expect(wherePhrase({ system: 'slack', dm: true }).text).toBe('in a Slack DM')
    expect(wherePhrase({ system: 'chat', channel: 'billing' }).text).toBe('in #billing')
    expect(wherePhrase({ system: 'chat', dm: true }).text).toBe('in a DM')
    expect(wherePhrase({ system: 'telegram', channel: 'Ops' }).text).toBe('in Telegram Ops')
    expect(wherePhrase({ system: 'timer' }).text).toBe('on a schedule')
    expect(wherePhrase({ system: 'linear' }).text).toBe('from Linear')
    expect(wherePhrase({ system: 'webhook' }).text).toBe('from a webhook')
    expect(wherePhrase({ system: 'ui' }).text).toBe('from the web app')
    // Without a place, by how it started.
    expect(wherePhrase(undefined, 'handoff').text).toBe('through intake')
    expect(wherePhrase(undefined, 'session').text).toBe('from another session')
    expect(wherePhrase(undefined, 'manual').text).toBe('started by hand')
  })

  it('says how a session stands in plain words', () => {
    const at = ago(120)
    expect(statusText(statusSentence('running', {}, NOW))).toBe('Working on it')
    expect(statusText(statusSentence('queued', {}, NOW))).toBe('Starting soon')
    expect(statusText(statusSentence('waiting', { waitingOn: 'Ana' }, NOW))).toBe('Waiting for Ana')
    expect(statusText(statusSentence('suspended', {}, NOW))).toBe('Waiting for a reply')
    expect(statusText(statusSentence('completed', { outcome: { lastOutcome: 'sent the report', lastOutcomeAt: at } }, NOW))).toBe(
      'Done 2h ago — sent the report',
    )
    // The stdlib's "failed: " prefix isn't repeated.
    expect(statusText(statusSentence('failed', { outcome: { lastOutcome: "failed: couldn't reach Stripe" } }, NOW))).toBe(
      "Failed — couldn't reach Stripe",
    )
    expect(statusText(statusSentence('idle', { lastActivityAt: ago(5) }, NOW))).toBe('Last active 5m ago')
    // Not working and waiting on a review: the review is what matters.
    expect(statusText(statusSentence('queued', { outcome: { waitingFor: ['review of mp/x'] } }, NOW))).toBe(
      'Waiting for review of mp/x',
    )
  })

  it('groups by day, with what is in progress first', () => {
    const row = (id: string, activity: string, status: string, runState: string | null = null): SessionListItem =>
      ({
        session: { id, createdAt: activity, updatedAt: activity, data: { title: id, rootId: id, depth: 0, status } },
        employee: { id: 'emp_1', name: 'E' },
        runState,
        tokens: {},
        children: 0,
        lastActivityAt: activity,
        startedFrom: 'manual',
      }) as unknown as SessionListItem
    const rows = [
      row('old', ago(60 * 24 * 5), 'done'),
      row('yesterday', ago(60 * 24), 'done'),
      row('today', ago(10), 'done'),
      row('live-old', ago(60 * 24 * 3), 'active', 'running'),
      row('waits', ago(60 * 24 * 2), 'waiting'),
    ]
    const groups = groupSessions(rows, 'day', 'activity', NOW)
    expect(groups.map((g) => g.label)).toEqual(['In progress', 'Today', 'Yesterday', 'Earlier'])
    expect(groups[0]!.rows.map((r) => r.session.id)).toEqual(['waits', 'live-old'])
    expect(groupSessions(rows, 'day', 'oldest', NOW).map((g) => g.label)).toEqual([
      'In progress',
      'Earlier',
      'Yesterday',
      'Today',
    ])
    expect(dayGroup(ago(1), NOW)).toBe('Today')
  })

  it('knows background sessions: intakes and ongoing sessions', () => {
    const s = (meta: Record<string, Json>, startedFrom = 'manual') =>
      ({ session: { data: { meta } }, startedFrom }) as unknown as SessionListItem
    expect(isBackground(s({ role: 'router' }))).toBe(true)
    expect(isBackground(s({ context: true }))).toBe(true)
    expect(isBackground(s({}, 'router'))).toBe(true)
    expect(isBackground(s({}))).toBe(false)
  })
})

// A history: a request, three searches, two reads, a failed call, code that made a chart, then the answer;
// an hour later a follow-up.
const at = (min: number) => new Date(NOW - (120 - min) * 60_000).toISOString()
let n = 0
const e = (kind: ApiEntry['kind'], content: unknown, min: number, meta: Record<string, Json> = {}): ApiEntry => ({
  id: `ent_${++n}`,
  parent: n > 1 ? `ent_${n - 1}` : null,
  kind,
  content: content as Json,
  hash: `h${n}`,
  meta,
  createdAt: at(min),
})
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, name, arguments: JSON.stringify(args) })
const result = (id: string, name: string, output: unknown, min: number, isError = false) =>
  e('tool_result', { toolCallId: id, name, output, ...(isError ? { isError } : {}) }, min)
const usage = { usage: { input: 12000, output: 90, cached: 11000 } }
const history = (): ApiEntry[] => {
  n = 0
  return [
    e('system', { text: 'You are Billing Bot.' }, 0),
    e('user', { text: 'Put together the payout report.' }, 1),
    e(
      'assistant',
      {
        text: null,
        reasoning: 'Look for last week first.',
        toolCalls: [call('a', 'mcp.slack.search', { query: 'payout' }), call('b', 'mcp.slack.search', { query: 'returned' })],
      },
      2,
      usage,
    ),
    result('a', 'mcp.slack.search', { matches: [] }, 2),
    result('b', 'mcp.slack.search', { matches: [] }, 2),
    e(
      'assistant',
      { text: null, toolCalls: [call('c', 'git.read', { path: 'a.md' }), call('d', 'git.read', { path: 'b.ts' })] },
      3,
      usage,
    ),
    result('c', 'git.read', '# A', 3),
    result('d', 'git.read', 'export {}', 3),
    e('assistant', { text: null, toolCalls: [call('f', 'mcp.stripe.list_payouts')] }, 4, usage),
    result('f', 'mcp.stripe.list_payouts', { error: 'ETIMEDOUT', message: 'connect ETIMEDOUT api.stripe.example:443' }, 4, true),
    e('assistant', { text: null, toolCalls: [call('g', 'code.run', { code: 'chart()' })] }, 5, usage),
    result('g', 'code.run', { stdout: 'ok', files: ['/exports/chart.png'] }, 5),
    e('assistant', { text: 'The report: USD 48.2k.' }, 6, usage),
    e('user', { text: 'Add last week too?' }, 70),
    e('assistant', { text: 'Added: up 12%.' }, 71, usage),
  ]
}

describe('the history folded into steps', () => {
  it('folds tool calls between messages into steps that say what was done', () => {
    const items = pairToolResults(history())
    const segs = segmentHistory(items, planChat(items))
    expect(segs.map((s) => s.kind)).toEqual(['entry', 'entry', 'work', 'say', 'entry', 'say'])
    const work = segs[2]!
    if (work.kind !== 'work') throw new Error('not a step')
    expect(work.calls).toHaveLength(6)
    expect(work.reasoning).toEqual(['Look for last week first.'])
    expect(describeWork(work.calls.map((c) => c.call))).toBe('searched Slack ×2, read 2 files, checked Stripe, ran code')
    expect(producedFiles(work.calls)).toEqual([{ path: '/exports/chart.png', image: true }])
    // The last words before the next request are the answer, in each turn.
    expect(segs.filter((s) => s.kind === 'say').map((s) => (s.kind === 'say' ? s.answer : null))).toEqual([true, true])
  })

  it('says what went wrong in words', () => {
    const out = { error: 'ETIMEDOUT', message: 'connect ETIMEDOUT api.stripe.example:443' }
    expect(errorTitle('mcp.stripe.list_payouts', out)).toBe("Couldn't reach Stripe")
    expect(errorLine(out)).toBe('connect ETIMEDOUT api.stripe.example:443')
    expect(errorTitle('mcp.slack.post_message', '{"error":"not_in_channel","message":"slack: not_in_channel"}')).toBe(
      'Something went wrong with Slack',
    )
    expect(errorTitle('chat.post', { error: 'no such channel: #finance' })).toBe("Couldn't find it in chat")
    expect(errorTitle('mcp.linear.update_issue', 'permission denied')).toBe("Wasn't allowed to use Linear")
  })

  it('shows steps collapsed, opens them to every call, and keeps errors, files and gaps in view', () => {
    render(
      <Timeline
        entries={history()}
        chatContext={{ employee: { id: 'emp_1', name: 'Billing Bot' }, fileUrl: (p) => `/files${p}` }}
      />,
    )
    const step = screen.getByTestId('work-step')
    expect(within(step).getByTestId('work-summary')).toHaveTextContent(
      'Worked: searched Slack ×2, read 2 files, checked Stripe, ran code',
    )
    expect(screen.queryAllByTestId('tool-call')).toHaveLength(0)
    // The error and the chart show while the step is folded.
    const callout = within(step).getByTestId('error-callout')
    expect(callout).toHaveTextContent("Couldn't reach Stripe")
    fireEvent.click(within(callout).getByRole('button', { name: 'Show error' }))
    expect(callout).toHaveTextContent('mcp.stripe.list_payouts')
    expect(within(step).getByTestId('produced-preview').getAttribute('src')).toBe('/files/exports/chart.png')
    fireEvent.click(within(step).getByTestId('work-summary'))
    expect(within(step).getAllByTestId('tool-call')).toHaveLength(6)
    expect(within(step).getByText('Reasoning')).toBeInTheDocument()
    // Token counts are technical: not in this view.
    expect(screen.queryByText(/12k in/)).toBeNull()
    // The instructions are folded to one line; the answers stand out; an hour's gap is marked.
    expect(screen.getByTestId('system-note')).toHaveTextContent('Instructions')
    expect(screen.getAllByTestId('answer')).toHaveLength(2)
    expect(screen.getByTestId('time-gap')).toHaveTextContent('An hour later')
  })

  it("previews a capture's screenshots and plays its video in the step", () => {
    n = 0
    const out = {
      dir: '/captures/2026-12-09-login',
      files: [
        { path: '/captures/2026-12-09-login/step-01-end.png', kind: 'screenshot' },
        { path: '/captures/2026-12-09-login/demo.webm', kind: 'video' },
      ],
    }
    const entries = [
      e('user', { text: 'Show me the new login page.' }, 1),
      e('assistant', { text: null, toolCalls: [call('k', 'env.capture', { port: 5173, steps: [] })] }, 2, usage),
      result('k', 'env.capture', out, 2),
      e('assistant', { text: 'Here it is.' }, 3, usage),
    ]
    const items = pairToolResults(entries)
    const work = segmentHistory(items, planChat(items)).find((s) => s.kind === 'work')!
    if (work.kind !== 'work') throw new Error('not a step')
    expect(producedFiles(work.calls)).toEqual([
      { path: '/captures/2026-12-09-login/step-01-end.png', image: true },
      { path: '/captures/2026-12-09-login/demo.webm', image: false, video: true },
    ])
    render(
      <Timeline
        entries={entries}
        chatContext={{ employee: { id: 'emp_1', name: 'Billing Bot' }, fileUrl: (p) => `/files${p}` }}
      />,
    )
    const step = screen.getByTestId('work-step')
    expect(within(step).getByTestId('produced-preview').getAttribute('src')).toBe(
      '/files/captures/2026-12-09-login/step-01-end.png',
    )
    const video = within(step).getByTestId('produced-video')
    expect(video.tagName).toBe('VIDEO')
    expect(video).toHaveAttribute('controls')
    expect(video.getAttribute('src')).toBe('/files/captures/2026-12-09-login/demo.webm')
  })

  it('shows everything as it is with technical details on', () => {
    render(<Timeline entries={history()} technical />)
    expect(screen.queryByTestId('work-step')).toBeNull()
    expect(screen.getAllByTestId('tool-call')).toHaveLength(6)
    expect(screen.getAllByText(/12k in · 90 out/).length).toBeGreaterThan(0)
  })
})

describe('the session page', () => {
  afterEach(() => localStorage.clear())

  it('tells who asked whom for what, and keeps engineering details under Details', async () => {
    renderAt(`/sessions/${SES.payoutReport}`)
    const summary = await screen.findByTestId('session-summary')
    expect(within(summary).getByTestId('who-asked')).toHaveTextContent('Ana Novak asked Billing Bot in Slack #billing')
    await waitFor(() =>
      expect(within(summary).getByTestId('session-request')).toHaveTextContent("put together this week's payout report"),
    )
    expect(within(summary).getByTestId('summary-status')).toHaveTextContent(/^Done/)
    expect(within(summary).getByTestId('summary-outcome')).toHaveTextContent('Sent week 48 next to week 49')
    // Tabs in plain words; empty ones are hidden.
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent)
    expect(tabs).toContain('History')
    expect(tabs.some((t) => t?.startsWith('Work log'))).toBe(true)
    expect(tabs).not.toContain('Checklist')
    expect(tabs).not.toContain('Conversations')
    // The slug and the session id are in Details, closed at first.
    const props = screen.getByTestId('properties')
    expect(within(props).queryByText(SES.payoutReport)).toBeNull()
    await userEvent.click(within(props).getByRole('button', { name: /Details/ }))
    expect(within(props).getByText(SES.payoutReport)).toBeInTheDocument()
    expect(within(props).getByText('@billing-bot#payout-report-week-49')).toBeInTheDocument()
  })

  it('remembers the technical details switch for the viewer', async () => {
    const first = renderAt(`/sessions/${SES.payoutReport}`)
    await screen.findAllByTestId('work-step')
    expect(screen.queryAllByTestId('tool-call')).toHaveLength(0)
    await userEvent.click(screen.getByRole('switch', { name: 'Show technical details' }))
    expect(screen.getAllByTestId('tool-call').length).toBeGreaterThan(5)
    first.unmount()
    renderAt(`/sessions/${SES.payoutReport}`)
    await waitFor(() => expect(screen.getAllByTestId('tool-call').length).toBeGreaterThan(5))
    expect(screen.getByRole('switch', { name: 'Show technical details' })).toBeChecked()
  })
})

describe('the sessions list', () => {
  it('hides background sessions until asked', async () => {
    renderAt('/sessions?idle=1')
    await screen.findAllByTestId('session-row')
    const titles = () => screen.queryAllByTestId('session-title').map((t) => t.textContent)
    expect(titles()).not.toContain('Billing intake')
    expect(titles()).toContain('Weekly payout report')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Show background sessions' }))
    await waitFor(() => expect(titles()).toContain('Billing intake'))
  })
})

describe('follows grouped by conversation', () => {
  const sub = (id: string, ref: string, active = true, createdAt = '2026-01-01T00:00:00.000Z', system = 'slack') => ({
    id,
    createdAt,
    data: { active, subject: { system, ref } },
  })

  it("puts a DM's many threads in one group, active and newest first, and leaves other subjects alone", () => {
    const groups = followGroups([
      sub('s1', 'D0TEST0001/1.1', true, '2026-01-01T00:00:01.000Z'),
      sub('s2', 'D0TEST0001/1.2', true, '2026-01-01T00:00:03.000Z'),
      sub('s3', 'D0TEST0001/1.3', false, '2026-01-01T00:00:05.000Z'),
      sub('s4', 'C0TEST0002/2.1'),
      sub('s5', 'acme/app!12', true, '2026-01-01T00:00:00.000Z', 'gitlab'),
      sub('s6', 'acme/app!13', true, '2026-01-01T00:00:00.000Z', 'gitlab'),
    ])
    const dm = groups.find((g) => g[0]!.data.subject.ref.startsWith('D0TEST0001'))!
    expect(dm.map((s) => s.id)).toEqual(['s2', 's1', 's3'])
    expect(groups).toHaveLength(4)
    expect(groups.filter((g) => g[0]!.data.subject.system === 'gitlab')).toHaveLength(2)
  })
})

describe('follows, a few at a time', () => {
  const sub = (id: string, ref: string, i: number) =>
    ({
      id,
      kind: 'subscription',
      version: 1,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      data: { sessionId: 'ses_x', subject: { system: 'slack', ref }, primary: true, active: true },
    }) as unknown as Parameters<typeof FollowsList>[0]['subs'][number]

  it('shows five rows and "Show N more"; a DM with many threads opens ten of them, then "Show more"', async () => {
    const subs = [
      ...Array.from({ length: 25 }, (_, i) => sub(`dm${i}`, `D0TEST0001/17000000${String(i).padStart(2, '0')}.000100`, i)),
      ...Array.from({ length: 7 }, (_, i) => sub(`ch${i}`, `C0TEST${i}/1700000000.000100`, 100 + i)),
    ]
    render(
      <MemoryRouter>
        <FollowsList subs={subs} threads={[]} sessionId="ses_x" />
      </MemoryRouter>,
    )
    const list = screen.getByTestId('follows')
    // 8 conversations (the DM + 7 channels): 5 shown.
    expect(within(list).getByTestId('follows-more')).toHaveTextContent('Show 3 more')
    fireEvent.click(within(list).getByTestId('follows-more'))
    expect(within(list).getByTestId('follows-more')).toHaveTextContent('Show fewer')
    // The DM: its row says 25 threads; opened, 10 of the other 24, then "Show more (14)".
    const group = within(list).getByTestId('follow-group')
    fireEvent.click(within(group).getByText('25 threads'))
    await waitFor(() => expect(within(group).getByTestId('follow-group-more')).toHaveTextContent('Show more (14)'))
  })
})
