import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { FilterBar } from '../src/components/filter-bar.tsx'
import { CONCEPTS, eventLabel, sourceLabel, sourceSystem, subscriptionRole, systemLabel } from '../src/lib/glossary.ts'
import { createMockDataLayer, EMP, SES } from '../src/mock/index.ts'

function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

describe('the glossary', () => {
  it('names sources, event types and subject systems in words', () => {
    expect(sourceLabel('mcp:slack')).toBe('Slack')
    expect(sourceLabel('integration:gitlab')).toBe('GitLab')
    expect(sourceLabel('chat')).toBe('Harness chat')
    expect(sourceLabel('webhook:deploys')).toBe('Webhook · deploys')
    expect(sourceLabel('mcp:zendesk')).toBe('Zendesk')
    expect(sourceLabel('mcp:acme-crm')).toBe('Acme-crm')
    expect(sourceSystem('integration:slack')).toBe('slack')
    expect(eventLabel('message.posted')).toBe('Message posted')
    expect(eventLabel('merge_request.opened')).toBe('Merge request opened')
    expect(eventLabel('build.finished')).toBe('Build finished')
    expect(eventLabel('issue.*')).toBe('Any issue event')
    expect(systemLabel('mp')).toBe('Harness chat')
    expect(subscriptionRole(true).label).toBe(CONCEPTS.primary.label)
    // Every concept has a name and a one-line explanation.
    for (const t of Object.values(CONCEPTS)) {
      expect(t.label).toBeTruthy()
      expect(t.explain.length).toBeGreaterThan(20)
    }
  })
})

describe('plain words on the pages', () => {
  it('the employee page calls its router context Intake, with a what’s-this, and has no New employee button', async () => {
    renderAt(`/employees/${EMP.billing}`)
    const profile = await screen.findByTestId('employee-profile')
    expect(within(profile).getByText('Intake')).toBeInTheDocument()
    expect(within(profile).getByRole('button', { name: 'What’s “Intake”?' })).toBeInTheDocument()
    expect(within(profile).queryByText(/Router context|router session/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'New employee' })).toBeNull()
  })

  it('a session’s follows read in words, the raw system on hover', async () => {
    renderAt(`/sessions/${SES.deploy214}`)
    const title = await screen.findByText('Follows', {}, { timeout: 5000 })
    const panel = title.closest('div')!.parentElement!
    await waitFor(() => expect(within(panel).getAllByText(CONCEPTS.primary.label).length).toBeGreaterThan(0))
    expect(within(panel).queryByText(/^primary$/)).toBeNull()
    expect(within(panel).getAllByText('GitLab')[0]).toHaveAttribute('title', 'gitlab')
  })
})

describe('the filter bar on a phone', () => {
  it('keeps the search in the bar and moves the filters into a sheet with a count, Clear and Done', async () => {
    const width = window.innerWidth
    window.innerWidth = 375
    let cleared = 0
    try {
      render(
        <FilterBar search={<input aria-label="Search" />} active={2} onClear={() => cleared++}>
          <button type="button">Employee filter</button>
        </FilterBar>,
      )
      expect(screen.getByLabelText('Search')).toBeInTheDocument()
      expect(screen.queryByText('Employee filter')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Filters, 2 set' }))
      const sheet = await screen.findByTestId('filter-sheet')
      expect(within(sheet).getByText('Employee filter')).toBeInTheDocument()
      fireEvent.click(within(sheet).getByRole('button', { name: 'Clear filters' }))
      expect(cleared).toBe(1)
      fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }))
      await waitFor(() => expect(screen.queryByTestId('filter-sheet')).toBeNull())
    } finally {
      window.innerWidth = width
    }
  })

  it('shows everything inline on a wide screen', () => {
    render(
      <FilterBar search={<input aria-label="Search" />} active={0} searching onClear={() => {}}>
        <button type="button">Employee filter</button>
      </FilterBar>,
    )
    expect(screen.getByText('Employee filter')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull()
  })
})
