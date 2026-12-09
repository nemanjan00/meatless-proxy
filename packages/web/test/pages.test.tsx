import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { CHN, CON, createMockDataLayer, SES } from '../src/mock/index.ts'
import { applyNowEvent } from '../src/pages/now.tsx'

function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { ...utils, data }
}

describe('pages against the mock API', () => {
  it('Now shows running cards, waiting rows and streams deltas', async () => {
    const { data } = renderAt('/now')
    const cards = await screen.findAllByTestId('now-card')
    expect(cards).toHaveLength(3)
    expect(screen.getAllByTestId('now-row').length).toBeGreaterThanOrEqual(5)
    const card = cards.find((c) => within(c).queryByText('PAY-123: refund a double charge'))!
    act(() => {
      data.live.emit('step.started', { runId: 'run_01JB0000000000000000000004', sessionId: SES.pay123, step: 9, kind: 'model' })
      data.live.emit('model.delta', {
        runId: 'run_01JB0000000000000000000004',
        sessionId: SES.pay123,
        content: 'Streaming hello',
      })
    })
    expect(within(card).getByText('Streaming hello')).toBeInTheDocument()
  })

  it('Sessions groups rows by day and filters', async () => {
    renderAt('/sessions')
    // Only what's being worked on loads at first; the rest is one click away.
    const working = (await screen.findAllByTestId('session-row')).length
    fireEvent.click(await screen.findByTestId('show-idle-sessions'))
    await waitFor(() => expect(screen.getAllByTestId('session-row').length).toBeGreaterThan(working))
    const rows = screen.getAllByTestId('session-row')
    expect(rows.length).toBeGreaterThan(15)
    // What's being worked on first, then the days.
    const headings = [...document.querySelectorAll('section > h2')].map((h) => h.textContent)
    expect(headings[0]).toMatch(/^In progress/)
    expect(headings.some((h) => /^(Today|Yesterday|Earlier)/.test(h ?? ''))).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: 'Ongoing' }))
    await waitFor(() => expect(screen.getAllByTestId('session-row').length).toBeLessThan(rows.length))
  })

  it('Session detail shows the document, history, properties and the tree', async () => {
    renderAt(`/sessions/${SES.pay123}`)
    expect(await screen.findByRole('heading', { level: 2, name: 'PAY-123: refund a double charge' })).toBeInTheDocument()
    await screen.findByTestId('timeline')
    // Tool calls are folded into steps; the technical view shows each one.
    expect(screen.getAllByTestId('work-step').length).toBeGreaterThan(0)
    expect(screen.queryAllByTestId('tool-call')).toHaveLength(0)
    fireEvent.click(screen.getByRole('switch', { name: 'Show technical details' }))
    expect(screen.getAllByTestId('tool-call').length).toBeGreaterThan(2)
    expect(screen.getByTestId('pointer-entry')).toBeInTheDocument()
    expect(within(screen.getByTestId('properties')).getByText('Billing Bot')).toBeInTheDocument()
    // The model its runs call, and where that comes from: under Details.
    expect(screen.queryByTestId('session-model')).toBeNull()
    fireEvent.click(within(screen.getByTestId('properties')).getByRole('button', { name: /Details/ }))
    expect(screen.getByTestId('session-model')).toHaveTextContent(
      /·\s*(pinned on this session|employee's model|deployment default)/,
    )
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Related' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }))
    const tree = await screen.findByTestId('session-tree')
    expect(within(tree).getAllByTestId('tree-node').length).toBe(9)
  })

  it('Session detail and the list say what a session waits for, not just its status', async () => {
    renderAt(`/sessions/${SES.deploy214}`)
    const outcome = await screen.findByTestId('session-outcome')
    expect(within(outcome).getByTestId('summary-status')).toHaveTextContent(
      'Waiting for review of mp/fix-login in local project portal',
    )
  })

  it('Session rows say how they stand in words', async () => {
    renderAt('/sessions')
    await screen.findAllByTestId('session-row')
    const lines = screen.getAllByTestId('session-status-text').map((x) => x.textContent)
    expect(lines).toContain('Waiting for review of mp/fix-login in local project portal')
  })

  it('Session tree collapses a subtree', async () => {
    renderAt(`/sessions/${SES.pay123}?tab=tree`)
    const tree = await screen.findByTestId('session-tree')
    await waitFor(() => expect(within(tree).getAllByTestId('tree-node')).toHaveLength(9))
    fireEvent.click(within(tree).getByRole('button', { name: 'Collapse PAY-123: refund a double charge' }))
    expect(within(tree).getAllByTestId('tree-node')).toHaveLength(5)
    expect(within(tree).getByRole('button', { name: 'Expand PAY-123: refund a double charge' })).toHaveTextContent('+4')
  })

  it('Branches tab draws the entry tree', async () => {
    renderAt(`/sessions/${SES.pay123}?tab=branches`)
    const t = await screen.findByTestId('entry-tree')
    expect(within(t).getByText(/rewound/)).toBeInTheDocument()
    expect(within(t).getByText(/offloaded/)).toBeInTheDocument()
  })

  it('Lineage shows the origin chain', async () => {
    renderAt(`/lineage/${SES.pay123}`)
    const chain = await screen.findByTestId('origin-chain')
    expect(within(chain).getByText(/Event: Customer charged twice/)).toBeInTheDocument()
    expect(within(chain).getByText(/Session: PAY-123/)).toBeInTheDocument()
  })

  it('Triggers shows the map and unmatched events', async () => {
    renderAt('/triggers')
    // Under the full parallel run the page fills in over several renders: wait for each part.
    const slow = { timeout: 5000 }
    const map = await screen.findByTestId('trigger-map', undefined, slow)
    expect(await within(map).findByText('New PAY task', undefined, slow)).toBeInTheDocument()
    await waitFor(
      () => expect(within(screen.getByTestId('unmatched')).getAllByRole('link').length).toBeGreaterThanOrEqual(2),
      slow,
    )
  }, 20_000)

  it('Chat shows a thread with tags and posts a reply', async () => {
    const { data } = renderAt(`/chat/${CHN.billing}/msg_01JB0000000000000000000001`)
    const thread = await screen.findByTestId('thread')
    await within(thread).findByText(/Found it/)
    const box = within(thread).getByLabelText('Message')
    fireEvent.change(box, { target: { value: 'Approved, go ahead' } })
    fireEvent.click(within(thread).getByRole('button', { name: /Send/ }))
    await within(thread).findByText('Approved, go ahead')
    const t = await data.api.thread('msg_01JB0000000000000000000001')
    expect(t.replies.at(-1)!.data.text).toBe('Approved, go ahead')
  })

  it('Usage shows totals and the breakdown table', async () => {
    renderAt('/usage?view=tokens')
    const totals = await screen.findByTestId('usage-totals')
    expect(within(totals).getByText('Tokens')).toBeInTheDocument()
    expect(await screen.findByRole('columnheader', { name: /Total/ })).toBeInTheDocument()
  })

  it('Usage → Activity shows people, employees, projects and sources over a period', async () => {
    renderAt('/usage?view=activity')
    const totals = await screen.findByTestId('activity-totals')
    expect(within(totals).getByText('Runs')).toBeInTheDocument()
    const people = screen.getByTestId('activity-people')
    expect(within(people).getByText('Ana Novak')).toBeInTheDocument()
    expect(within(screen.getByTestId('activity-employees')).getByText('Billing Bot')).toBeInTheDocument()
    expect(within(screen.getByTestId('activity-projects')).getByText('Payments API')).toBeInTheDocument()
    expect(within(screen.getByTestId('activity-sources')).getByText('slack')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'activity' })).toHaveAttribute('aria-selected', 'true')
    // Ninety days have more runs than seven.
    const runs = () =>
      Number(
        within(screen.getByTestId('activity-totals'))
          .getAllByText(/^[\d,]+$/)[0]!
          .textContent!.replace(/,/g, ''),
      )
    const week = runs()
    fireEvent.click(screen.getByRole('button', { name: '90d' }))
    await waitFor(() => expect(runs()).toBeGreaterThan(week))
    fireEvent.click(screen.getByRole('tab', { name: 'tokens' }))
    expect(await screen.findByTestId('usage-totals')).toBeInTheDocument()
  })

  it('Project detail renders the generated properties form with extension fields', async () => {
    renderAt('/projects/pro_01JB0000000000000000000001')
    const form = await screen.findByTestId('record-form')
    expect(within(form).getByText('Extension fields')).toBeInTheDocument()
    expect(within(form).getByLabelText(/Oncall rotation/)).toHaveValue('payments-primary')
    expect(screen.getByTestId('links-graph')).toBeInTheDocument()
  })

  it('References are picked by name with a typeahead, not typed as ids', async () => {
    const { data } = renderAt(`/records/contact/${CON.ana}`)
    const form = await screen.findByTestId('record-form')
    // Manager shows the name; change it by typing a name.
    expect(await within(form).findByText('Dana Park')).toBeInTheDocument()
    fireEvent.click(within(form).getByRole('button', { name: 'Change Manager' }))
    const box = await within(form).findByLabelText(/Manager/, { selector: 'input' })
    fireEvent.change(box, { target: { value: 'chen' } })
    const option = await within(form).findByRole('option', { name: /Chen Li/ })
    fireEvent.click(option)
    expect(await within(form).findByText('Chen Li')).toBeInTheDocument()
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await data.api.getRecord('contact', CON.ana)).data.manager).toBe(CON.chen))
  })

  it('Settings writes secrets without reading them back', async () => {
    const { data } = renderAt('/settings/secrets')
    await screen.findByTestId('secrets')
    fireEvent.click(screen.getByRole('button', { name: /Add secret/ }))
    await screen.findByRole('dialog')
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'new_token' } })
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: 'sk-test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save secret' }))
    await waitFor(async () => expect((await data.api.secrets()).some((s) => s.name === 'NEW_TOKEN')).toBe(true))
    expect(JSON.stringify(await data.api.secrets())).not.toContain('sk-test')
  })

  it('Inbox lists items', async () => {
    renderAt('/inbox')
    // 6, 4 proposals waiting for approval (mock/proposals.ts), a housekeeping review and its struggles (mock/housekeeping.ts)
    expect((await screen.findAllByTestId('inbox-item')).length).toBe(12)
  })

  it('Inbox marks everything read, and clears', async () => {
    const { data } = renderAt('/inbox')
    await screen.findAllByTestId('inbox-item')
    fireEvent.click(screen.getByRole('button', { name: /Mark all read/ }))
    await waitFor(async () => expect((await data.api.inbox()).every((i) => i.read)).toBe(true))
    expect(screen.getByRole('button', { name: /Mark all read/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Clear/ }))
    expect(await screen.findByText("You're all caught up.")).toBeInTheDocument()
    expect(await data.api.inbox()).toEqual([])
  })
})

describe('applyNowEvent', () => {
  it('ignores events for unknown runs', async () => {
    const { api } = createMockDataLayer({ now: Date.now() })
    const snap = await api.now()
    const e = {
      type: 'event',
      channel: 'now',
      topic: 'model.delta',
      payload: { runId: 'run_x', sessionId: 's', content: 'x' },
      at: '',
    } as const
    expect(applyNowEvent(snap, e)).toBe(snap)
  })
  it('adds usage to the run totals', async () => {
    const { api } = createMockDataLayer({ now: Date.now() })
    const snap = await api.now()
    const item = snap.items.find((i) => i.run.data.state === 'running')!
    const next = applyNowEvent(snap, {
      type: 'event',
      channel: 'now',
      topic: 'usage.recorded',
      payload: {
        runId: item.run.id,
        sessionId: item.session.id,
        employeeId: item.employee.id,
        model: 'm',
        usage: { input: 100, output: 10, cached: 50 },
        cost: 0.01,
      },
      at: '',
    })
    const after = next.items.find((i) => i.run.id === item.run.id)!
    expect(after.tokens.total).toBe(item.tokens.total + 110)
    expect(after.tokens.calls).toBe(item.tokens.calls + 1)
  })
})
