import type { Me } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer } from '../src/mock/index.ts'

type Layer = ReturnType<typeof createMockDataLayer>

function renderAt(path: string, tweak?: (data: Layer) => void) {
  const data = createMockDataLayer({ now: Date.now() })
  tweak?.(data)
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

const as = (access: Me['access']) => (data: Layer) => {
  data.api.me = async () => ({ contactId: 'con_01JB0000000000000000000001', name: 'Ana Novak', access, via: 'session' })
}

describe('navigation by what people do', () => {
  it('groups each employee’s page and the proposals waiting under Employees, and calls routing Automation', async () => {
    const data = renderAt('/now')
    await screen.findAllByTestId('now-card')
    const employees = (await data.api.listRecords<{ name: string }>('employee')).items
    const label = await screen.findByText('Employees', { selector: '[data-sidebar="group-label"]' })
    const group = label.closest('[data-sidebar="group"]') as HTMLElement
    for (const e of employees)
      expect(within(group).getByRole('link', { name: e.data.name })).toHaveAttribute('href', `/employees/${e.id}`)
    expect(within(group).getByRole('link', { name: /Proposals/ })).toHaveAttribute('href', '/proposals')
    const pending = (await data.api.proposals({ state: 'pending' })).items.length
    if (pending) expect(await screen.findByTestId('badge-proposals')).toHaveTextContent(String(pending))
    expect(screen.getByText('Automation', { selector: '[data-sidebar="group-label"]' })).toBeInTheDocument()
    expect(screen.queryByText('Routing', { selector: '[data-sidebar="group-label"]' })).toBeNull()
  })

  it('shows members the employees but not the proposals', async () => {
    renderAt('/now', as('member'))
    await screen.findAllByTestId('now-card')
    const label = await screen.findByText('Employees', { selector: '[data-sidebar="group-label"]' })
    const group = label.closest('[data-sidebar="group"]') as HTMLElement
    expect(within(group).queryByRole('link', { name: /Proposals/ })).toBeNull()
  })

  it('sends the old Settings › Triggers to the Triggers page', async () => {
    renderAt('/settings/triggers')
    expect(await screen.findByRole('heading', { name: 'Triggers', level: 1 })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Triggers', current: 'page' })).not.toBeNull()
  })

  it('lists pages and actions before sessions in the command menu', async () => {
    renderAt('/now')
    await screen.findAllByTestId('now-card')
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getAllByText('Sessions', { selector: '[cmdk-group-heading]' })).toHaveLength(1))
    const headings = within(dialog)
      .getAllByText(/./, { selector: '[cmdk-group-heading]' })
      .map((h) => h.textContent)
    expect(headings.indexOf('Go to')).toBeLessThan(headings.indexOf('Sessions'))
    expect(headings.indexOf('Actions')).toBeLessThan(headings.indexOf('Sessions'))
  })

  it('asks before pausing every employee', async () => {
    let paused = 0
    renderAt('/now', (d) => {
      d.api.pauseAll = async () => {
        paused++
        return { paused: true, pausedAt: new Date().toISOString() }
      }
    })
    await screen.findAllByTestId('now-card')
    fireEvent.click(screen.getByRole('button', { name: /Pause all/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Pause all employees?')).toBeInTheDocument()
    expect(paused).toBe(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pause all' }))
    await waitFor(() => expect(paused).toBe(1))
  })
})
