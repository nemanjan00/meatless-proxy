import type { Me } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer } from '../src/mock/index.ts'

type Layer = ReturnType<typeof createMockDataLayer>

function renderAt(path: string, tweak?: (d: Layer) => void) {
  const data = createMockDataLayer({ now: Date.now() })
  tweak?.(data)
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

/** A half-set-up deployment: no limits yet, and nobody has written. */
const halfSetUp = (d: Layer) => {
  d.api.db.records.get('limit')?.clear()
  d.api.db.records.get('message')?.clear()
}

describe('the first-run checklist', () => {
  it('is hidden on a deployment that is set up', async () => {
    renderAt('/now')
    await screen.findAllByTestId('now-card')
    expect(screen.queryByTestId('setup-checklist')).toBeNull()
  })

  it('shows on Now for admins, ticks steps from real state, links each to its setup, and is dismissible', async () => {
    renderAt('/now', halfSetUp)
    const card = await screen.findByTestId('setup-checklist')
    expect(within(card).getByText(/of 5/)).toBeInTheDocument()
    expect(within(card).getByTestId('setup-step-employee')).toHaveAttribute('data-done', 'true')
    expect(within(card).getByTestId('setup-step-limits')).not.toHaveAttribute('data-done')
    expect(within(within(card).getByTestId('setup-step-limits')).getByRole('link')).toHaveAttribute('href', '/settings/limits')
    expect(within(within(card).getByTestId('setup-step-message')).getByRole('link')).toHaveAttribute('href', '/chat')
    fireEvent.click(within(card).getByRole('button', { name: /Dismiss/ }))
    await waitFor(() => expect(screen.queryByTestId('setup-checklist')).toBeNull())
  })

  it('is an inbox item for admins while it isn’t done, and not for members', async () => {
    renderAt('/inbox', halfSetUp)
    expect(await screen.findByText('Finish setting up')).toBeInTheDocument()
    renderAt('/now', (d) => {
      halfSetUp(d)
      d.api.me = async () => ({
        contactId: 'con_01JB0000000000000000000001',
        name: 'Ana Novak',
        access: 'member' as Me['access'],
        via: 'session',
      })
    })
    await screen.findAllByTestId('now-card')
    expect(screen.queryByTestId('setup-checklist')).toBeNull()
  })
})
