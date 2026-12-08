import type { Access } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { CON, createMockDataLayer } from '../src/mock/index.ts'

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

describe('Usage → Activity: response times', () => {
  it('shows medians and p90s, per employee and channel, the slowest and the unanswered, linking to sessions', async () => {
    renderAt('/usage?view=activity')
    const section = await screen.findByTestId('response-times', undefined, { timeout: 5000 })
    const totals = within(section).getByTestId('response-totals')
    expect(within(totals).getByText('First reply, median')).toBeInTheDocument()
    expect(within(totals).getByText('No reply')).toBeInTheDocument()
    expect(within(within(section).getByTestId('response-employees')).getByText('Billing Bot')).toBeInTheDocument()
    expect(within(within(section).getByTestId('response-channels')).getByText('#lunch')).toBeInTheDocument()
    const slowest = within(section).getByTestId('response-slowest')
    const links = within(slowest).getAllByRole('link')
    expect(links.length).toBeGreaterThan(0)
    expect(links.length).toBeLessThanOrEqual(10)
    expect(links[0]).toHaveAttribute('href', expect.stringMatching(/^\/sessions\/ses_/))
    // Ninety days have more requests than seven.
    const asked = () =>
      Number(
        within(screen.getByTestId('response-totals'))
          .getAllByText(/^[\d,]+$/)[0]!
          .textContent!.replace(/,/g, ''),
      )
    const week = asked()
    fireEvent.click(screen.getByRole('button', { name: '90 days' }))
    await waitFor(() => expect(asked()).toBeGreaterThan(week))
  })

  it('is for admins only in the mock too', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    data.api.me = async () => ({ contactId: CON.ana, name: 'Ana Novak', access: 'member', via: 'session' })
    await expect(data.api.responseTimes('7d')).rejects.toMatchObject({ status: 403 })
  })
})
