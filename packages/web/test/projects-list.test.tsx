import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer } from '../src/mock/index.ts'
import { EXPANDED_KEY } from '../src/pages/projects.tsx'

function renderProjects() {
  const data = createMockDataLayer({ now: Date.now() })
  data.api.me = async () => ({ contactId: 'con_01JB0000000000000000000001', name: 'Ana Novak', access: 'admin', via: 'session' })
  render(
    <MemoryRouter initialEntries={['/projects']}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

const group = async (id: string) =>
  (await screen.findAllByTestId('project-group')).find((g) => g.dataset.group === id) ??
  Promise.reject(new Error(`no group ${id}`))
const groupLabels = () => screen.queryAllByTestId('project-group').map((g) => g.textContent)
const names = () => screen.queryAllByTestId('project-row-name').map((n) => n.textContent)

beforeEach(() => localStorage.clear())

describe('Projects list: tree', () => {
  it('groups projects by repository group, with counts, top level open', async () => {
    const data = renderProjects()
    const tree = await screen.findByTestId('project-tree')
    expect(tree).toHaveAttribute('role', 'tree')
    const total = (await data.api.listRecords('project', { limit: 500 })).total
    expect(total).toBeGreaterThanOrEqual(100)
    expect(screen.getByTestId('project-count')).toHaveTextContent(String(total))

    const acme = await group('acme')
    expect(acme).toHaveAttribute('aria-expanded', 'true')
    expect(acme).toHaveAttribute('aria-level', '1')
    // Counts add up to every project.
    const top = screen.getAllByTestId('project-group').filter((g) => g.getAttribute('aria-level') === '1')
    const sum = top.reduce((s, g) => s + Number(within(g).getByTestId('project-group-count').textContent), 0)
    expect(sum).toBe(total)
    // Deeper groups start closed with this many projects.
    const billing = await group('acme/billing')
    expect(billing).toHaveAttribute('aria-expanded', 'false')
    expect(within(billing).getByTestId('project-group-count')).toHaveTextContent('12')
    expect(names()).not.toContain('Dunning')
    // Projects with no repository are under Other; Payments API sits in acme itself.
    expect(groupLabels().at(-1)).toMatch(/^Other/)
    expect(names()).toContain('Payments API')
    expect(names()).toContain('Infra Platform')
  })

  it('opens and closes groups by click, remembers it, and has expand and collapse all', async () => {
    const user = userEvent.setup()
    renderProjects()
    await user.click(await group('acme/billing'))
    expect(await group('acme/billing')).toHaveAttribute('aria-expanded', 'true')
    expect(names()).toContain('Dunning')
    expect(JSON.parse(localStorage.getItem(EXPANDED_KEY)!)).toMatchObject({ 'acme/billing': true })

    // Remembered on the next visit.
    cleanup()
    renderProjects()
    await waitFor(() => expect(names()).toContain('Dunning'))

    await user.click(screen.getByRole('button', { name: /Collapse all/ }))
    await waitFor(() =>
      expect(screen.getAllByTestId('project-group').every((g) => g.getAttribute('aria-expanded') === 'false')).toBe(true),
    )
    expect(names()).toEqual([])
    await user.click(screen.getByRole('button', { name: /Expand all/ }))
    await waitFor(() => expect(names()).toContain('Card Gateway'))
  })

  it('still works when storage is unusable', async () => {
    localStorage.setItem(EXPANDED_KEY, 'not json')
    renderProjects()
    expect(await group('acme')).toHaveAttribute('aria-expanded', 'true')
  })

  it('moves with the arrow keys: right opens, left closes or goes to the parent, enter opens a project', async () => {
    const user = userEvent.setup()
    renderProjects()
    const acme = await group('acme')
    acme.focus()
    await user.keyboard('{ArrowDown}')
    const billing = await group('acme/billing')
    expect(billing).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    await waitFor(async () => expect(await group('acme/billing')).toHaveAttribute('aria-expanded', 'true'))
    await user.keyboard('{ArrowRight}')
    // Into the first child: the integrations subgroup.
    expect(await group('acme/billing/integrations')).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(await group('acme/billing')).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    await waitFor(async () => expect(await group('acme/billing')).toHaveAttribute('aria-expanded', 'false'))
    await user.keyboard('{ArrowLeft}')
    expect(await group('acme')).toHaveFocus()

    await user.keyboard('{End}')
    const last = screen.getAllByTestId('record-row').at(-1)!
    expect(last).toHaveFocus()
    const name = within(last).getByTestId('project-row-name').textContent!
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('heading', { name })).toBeInTheDocument()
  })
})

describe('Projects list: fuzzy search', () => {
  it('"/" focuses search; matches rank, highlight, and Enter opens the best one', async () => {
    const user = userEvent.setup()
    renderProjects()
    await screen.findByTestId('project-tree')
    await user.keyboard('/')
    const search = screen.getByRole('textbox', { name: 'Search projects' })
    expect(search).toHaveFocus()
    await user.keyboard('bilapi')
    const results = await screen.findByTestId('project-results')
    expect(results).toHaveAttribute('role', 'listbox')
    const first = within(results).getAllByTestId('record-row')[0]!
    expect(within(first).getByTestId('project-row-name')).toHaveTextContent('Billing API')
    expect([...within(first).getByTestId('project-row-name').querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'Bil',
      'API',
    ])
    expect(within(first).getByTestId('project-row-group')).toHaveTextContent('acme / billing')
    expect(first).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('project-count')).toHaveTextContent(/ of /)

    // Down moves the selection, Enter opens it.
    await user.keyboard('{ArrowDown}')
    const rows = within(results).getAllByTestId('record-row')
    expect(rows[1]).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowUp}{Enter}')
    expect(await screen.findByRole('heading', { name: 'Billing API' })).toBeInTheDocument()
  })

  it('finds by alias, repository path and description, and shows what matched', async () => {
    const user = userEvent.setup()
    renderProjects()
    const search = await screen.findByRole('textbox', { name: 'Search projects' })
    await user.type(search, 'vault')
    const byAlias = (await screen.findByTestId('project-results')).querySelector('[data-testid=record-row]')!
    expect(byAlias).toHaveTextContent('Secrets Operator')
    expect(byAlias).toHaveTextContent('vault-sync')

    await user.clear(search)
    await user.type(search, 'ml/fraud')
    await waitFor(() => expect(names()[0]).toBe('Fraud Scoring'))
    expect(screen.getAllByTestId('record-row')[0]).toHaveTextContent('acme/data/ml/fraud-scoring')

    await user.clear(search)
    await user.type(search, 'qwxz')
    expect(await screen.findByText('No projects match “qwxz”.')).toBeInTheDocument()
  })

  it('Esc clears the search and brings the tree back', async () => {
    const user = userEvent.setup()
    renderProjects()
    const search = await screen.findByRole('textbox', { name: 'Search projects' })
    await user.type(search, 'dunning')
    await waitFor(() => expect(names()).toEqual(['Dunning']))
    await user.keyboard('{Escape}')
    expect(search).toHaveValue('')
    expect(await screen.findByTestId('project-tree')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(search).not.toHaveFocus()
  })
})
