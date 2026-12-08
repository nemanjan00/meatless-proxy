import { ASSISTANT_EMPLOYEE_ID, type Access } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { EmployeeAvatar } from '../src/components/people.tsx'
import { addHeld, cleanSetup, heldAdded, parseList } from '../src/lib/proposals.ts'
import { CON, createMockDataLayer, PRO } from '../src/mock/index.ts'
import { PRP } from '../src/mock/proposals.ts'

function renderAt(path: string, access: Access = 'admin') {
  const data = createMockDataLayer({ now: Date.now() })
  data.api.me = async () => ({ contactId: CON.ana, name: 'Ana Novak', access, via: 'session' })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

describe('proposals list', () => {
  it('shows what waits for approval, with held items, and everything under All', async () => {
    renderAt('/proposals')
    const rows = await screen.findAllByTestId('proposal-row')
    expect(rows).toHaveLength(4)
    expect(within(rows[0]!).getByText('New employee: Goal Coach')).toBeInTheDocument()
    expect(within(rows[0]!).getByText('3 held')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'All' }))
    await waitFor(() => expect(screen.getAllByTestId('proposal-row')).toHaveLength(5))
  })

  it('a member sees only what they asked for, as My requests', async () => {
    renderAt('/proposals', 'member')
    expect(await screen.findByRole('heading', { name: 'My requests' })).toBeInTheDocument()
    // Ana asked for two; Bob's is not hers.
    await waitFor(() => expect(screen.getAllByTestId('proposal-row')).toHaveLength(3))
    expect(screen.queryByText('New employee: Standup Bot')).not.toBeInTheDocument()
  })

  it('an admin sees their own under ?mine=1', async () => {
    renderAt('/proposals?mine=1')
    expect(await screen.findByRole('heading', { name: 'My requests' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByTestId('proposal-row')).toHaveLength(3))
    expect(screen.getByRole('link', { name: 'All proposals' })).toBeInTheDocument()
  })

  it('a viewer sees none', async () => {
    renderAt('/proposals', 'viewer')
    expect(await screen.findByText(/Members and admins see proposals/)).toBeInTheDocument()
    expect(screen.queryAllByTestId('proposal-row')).toHaveLength(0)
  })
})

describe('following your own proposal (members)', () => {
  it('is read-only: no approve or reject, no adding held items, fields disabled', async () => {
    renderAt(`/proposals/${PRP.goals}`, 'member')
    expect(await screen.findByLabelText('Name')).toBeDisabled()
    expect(screen.queryByTestId('approve-proposal')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('held-items')).queryByRole('button', { name: /^Add/ })).not.toBeInTheDocument()
    expect(screen.getByText(/You may not grant these yourself/)).toBeInTheDocument()
    expect(screen.getByTestId('proposal-outcome')).toHaveTextContent('Waiting for an admin')
  })

  it("someone else's is not found", async () => {
    renderAt(`/proposals/${PRP.standup}`, 'member')
    expect(await screen.findByText(/not found/)).toBeInTheDocument()
  })
})

describe('reviewing a proposal', () => {
  it('shows the whole setup, adds a held item, and approving creates the employee', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/proposals/${PRP.goals}`)
    expect(await screen.findByLabelText('Name')).toHaveValue('Goal Coach')
    expect((screen.getByLabelText(/Standing instructions/) as HTMLTextAreaElement).value).toContain('how am I doing')
    const held = screen.getByTestId('held-items')
    expect(within(held).getByText(/Platform/)).toBeInTheDocument()
    await user.click(within(held).getByRole('button', { name: 'Add Projects' }))
    expect(within(held).getAllByRole('button', { name: 'Add Projects' })[0]).toBeDisabled()
    expect(within(screen.getByTestId('proposal-setup')).getByText('Platform')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Role'))
    await user.type(screen.getByLabelText('Role'), 'Goals coach')
    await user.click(screen.getByTestId('approve-proposal'))
    await waitFor(async () => expect((await data.api.proposal(PRP.goals)).state).toBe('approved'))
    const p = await data.api.proposal(PRP.goals)
    expect(p.payload).toMatchObject({ role: 'Goals coach', projects: [PRO.payments, PRO.platform] })
    expect(typeof p.result?.employeeId).toBe('string')
    // Gone from the inbox.
    expect((await data.api.inbox()).some((i) => i.proposalId === PRP.goals)).toBe(false)
  })

  it('rejects with a note', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/proposals/${PRP.billingChange}`)
    expect(await screen.findByText(/The change to Billing Bot/)).toBeInTheDocument()
    expect(screen.getAllByText(/Now:/).length).toBeGreaterThan(0)
    await user.click(screen.getByRole('button', { name: 'Reject' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Reject' })).toBeDisabled()
    await user.type(within(dialog).getByLabelText('Why'), 'Refunds stay with Support Bot.')
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }))
    await waitFor(async () => expect((await data.api.proposal(PRP.billingChange)).state).toBe('rejected'))
    expect(await screen.findByTestId('proposal-outcome')).toHaveTextContent('Refunds stay with Support Bot.')
  })

  it('a pending proposal is an approval in the inbox that opens it', async () => {
    renderAt('/inbox')
    expect(await screen.findByText('Approve: New employee: Goal Coach')).toBeInTheDocument()
  })
})

describe('the New employee dialog', () => {
  it('starts from the HR preset and sends it', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    let sent: unknown = null
    const create = data.api.createEmployee
    data.api.createEmployee = async (b) => {
      sent = b
      return create(b)
    }
    await user.click(await screen.findByRole('button', { name: /New employee/ }))
    const pick = await screen.findByLabelText(/Start from/)
    await waitFor(() => expect(within(pick).getByRole('option', { name: 'HR' })).toBeInTheDocument())
    fireEvent.change(pick, { target: { value: 'hr' } })
    expect(within(screen.getByTestId('new-employee-dialog')).getByLabelText(/^Name/)).toHaveValue('HR')
    await user.click(screen.getByRole('button', { name: 'Create employee' }))
    await waitFor(() => expect(sent).toMatchObject({ name: 'HR', handle: 'hr', preset: 'hr' }))
  })
})

describe('proposal helpers', () => {
  it('adds held items into the draft, and cleans it', () => {
    const item = { field: 'projects' as const, value: ['pro_2'], reason: 'x' }
    const d = addHeld({ projects: ['pro_1'] }, item)
    expect(d.projects).toEqual(['pro_1', 'pro_2'])
    expect(heldAdded(d, item)).toBe(true)
    expect(addHeld({}, { field: 'model', value: 'big', reason: 'x' })).toEqual({ model: 'big' })
    expect(cleanSetup({ name: ' A ', role: '  ', toolAllow: [] })).toEqual({ name: 'A', toolAllow: [] })
    expect(parseList('chat.*\nmemory.*, chat.*\n')).toEqual(['chat.*', 'memory.*'])
  })
})

describe('the dashboard assistant as an employee', () => {
  it('gets its own mark, not the employee avatar', () => {
    const { container } = render(
      <>
        <EmployeeAvatar name="Assistant" id={ASSISTANT_EMPLOYEE_ID} />
        <EmployeeAvatar name="Billing Bot" id="emp_01TEST" />
      </>,
    )
    expect(screen.getByRole('img', { name: 'Assistant' })).toHaveClass('bg-accent-tint')
    expect(screen.getByTitle('Billing Bot')).not.toHaveClass('bg-accent-tint')
    expect(container.querySelectorAll('.lucide-sparkles')).toHaveLength(1)
  })
})
