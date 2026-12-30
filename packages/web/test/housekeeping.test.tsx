import type { Access } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { CON, createMockDataLayer, EMP } from '../src/mock/index.ts'
import { MOCK_MEM } from '../src/mock/knowledge-data.ts'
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

describe('housekeeping on the employee page', () => {
  it('shows the schedules and runs, and Undo restores what dreaming archived', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/employees/${EMP.infra}`)
    // Under a full parallel run the section fills in over several renders: wait for each part, generously.
    const slow = { timeout: 5000 }
    const section = await screen.findByTestId('housekeeping', undefined, slow)
    expect(await within(section).findByText('0 3 * * *', undefined, slow)).toBeInTheDocument()
    const run = await within(section).findByTestId('housekeeping-run', undefined, slow)
    await waitFor(() => expect(run).toHaveTextContent(/Dreaming.*1 changed/), slow)
    await waitFor(
      () =>
        expect(within(section).getByTestId('housekeeping-signal')).toHaveTextContent(
          /14 of 14 memories reviewed.*kept 6 of 8 proposed edits \(75%\)/,
        ),
      slow,
    )
    await user.click(within(run).getByRole('button', { expanded: false }))
    const action = await within(run).findByTestId('housekeeping-action', undefined, slow)
    expect(action).toHaveTextContent('Bob owns the Helm charts.')
    await user.click(within(action).getByRole('button', { name: /Undo/ }))
    await waitFor(async () => expect((await data.api.memory(MOCK_MEM.superseded)).memory.data.archived).toBeUndefined(), slow)
    await waitFor(() => expect(within(screen.getByTestId('housekeeping-action')).getByText('undone')).toBeInTheDocument(), slow)
  }, 20_000)

  it('lets an admin pick what dreaming changes on its own for the employee', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/employees/${EMP.infra}`)
    const section = await screen.findByTestId('housekeeping')
    await user.click(await within(section).findByRole('combobox', { name: /what dreaming changes/i }))
    await user.click(await screen.findByRole('option', { name: /Proposes everything/ }))
    await waitFor(async () => expect((await data.api.housekeeping(EMP.infra)).dreamingApply.override).toBe('none'))
  })

  it('shows the shared memories’ dreaming on the Memory page, filtered to shared', async () => {
    const user = userEvent.setup()
    renderAt('/memory?employee=shared')
    const section = await screen.findByTestId('housekeeping')
    const run = await within(section).findByTestId('housekeeping-run')
    expect(within(section).queryByRole('button', { name: /Review now/ })).toBeNull()
    await user.click(within(run).getByRole('button', { expanded: false }))
    const action = await within(run).findByTestId('housekeeping-action')
    expect(action).toHaveTextContent(/Was: The office closes at 6/)
  })

  it('shows the review with its suggestions, and starts a run now', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/employees/${EMP.billing}`)
    const run = await screen.findByTestId('housekeeping-run')
    expect(run).toHaveTextContent(/Review.*6 suggestions/)
    await user.click(within(run).getByRole('button', { expanded: false }))
    expect(await within(run).findByText(/kept reaching for chat\.react/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Dreaming now/ }))
    await waitFor(async () =>
      expect((await data.api.housekeeping(EMP.billing)).runs.some((r) => r.trigger === 'manual')).toBe(true),
    )
  })

  it('lists where people struggled with the employee, each with a link to its session', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.billing}`)
    const run = await screen.findByTestId('housekeeping-run')
    await user.click(within(run).getByRole('button', { expanded: false }))
    const list = await within(run).findByTestId('housekeeping-struggles')
    expect(list).toHaveTextContent(/No reply\s*2/)
    expect(list).toHaveTextContent('Chen Li in #billing: no reply reached them')
    expect(list).toHaveTextContent('“any update?”')
    expect(list).toHaveTextContent('Eli Brown in DM: said it was wrong or incomplete')
    const links = within(list).getAllByRole('link', { name: 'Session' })
    expect(links.length).toBe(7)
    expect(links[0]).toHaveAttribute('href', expect.stringMatching(/^\/sessions\/ses_/))
  })

  it('is not shown to members', async () => {
    renderAt(`/employees/${EMP.billing}`, 'member')
    await screen.findByTestId('employee-page')
    expect(screen.queryByTestId('housekeeping')).toBeNull()
  })
})

describe('the memory cleanup proposal', () => {
  it('lists the edits; approving with one left out applies the rest', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/proposals/${PRP.cleanup}`)
    const edits = await screen.findAllByTestId('cleanup-edit')
    expect(edits).toHaveLength(1)
    expect(edits[0]).toHaveTextContent('Over-broad rule')
    expect(edits[0]).toHaveTextContent('Never answer billing questions in #support.')
    const checkbox = within(edits[0]!).getByRole('checkbox')
    await user.click(checkbox)
    expect(screen.getByTestId('approve-proposal')).toBeDisabled()
    await user.click(checkbox)
    await user.click(screen.getByTestId('approve-proposal'))
    await waitFor(async () => expect((await data.api.proposal(PRP.cleanup)).state).toBe('approved'))
    expect((await data.api.memory(MOCK_MEM.overbroad)).memory.data.archived).toBeTruthy()
  })
})

describe('the learned skill proposal', () => {
  it('shows what it came from; an admin edits the text and adds the skill', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/proposals/${PRP.learned}`)
    expect(await screen.findByTestId('skill-evidence')).toHaveTextContent('closed on Mondays')
    const body = screen.getByLabelText('Instructions')
    await user.clear(body)
    expect(screen.getByTestId('approve-proposal')).toBeDisabled()
    await user.type(body, 'Check the hours.')
    await user.click(screen.getByTestId('approve-proposal'))
    await waitFor(async () => expect((await data.api.proposal(PRP.learned)).state).toBe('approved'))
    const id = (await data.api.proposal(PRP.learned)).skillLearn!.skillId!
    expect((await data.api.skill(id)).skill.data.body).toBe('Check the hours.')
    expect(await screen.findByRole('link', { name: 'Open the skill' })).toHaveAttribute('href', `/skills/${id}`)
  })
})

describe('archived memories', () => {
  it('are hidden until the Archived filter, then shown with the reason and Restore', async () => {
    const user = userEvent.setup()
    renderAt(`/memory?archived=only`)
    const rows = await screen.findAllByTestId('memory-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent('Bob owns the Helm charts.')
    await user.click(rows[0]!)
    const box = await screen.findByTestId('memory-archived')
    expect(box).toHaveTextContent(/by dreaming/)
    await user.click(within(box).getByRole('button', { name: /Restore/ }))
    await waitFor(() => expect(screen.queryByTestId('memory-archived')).toBeNull())
  })
})
