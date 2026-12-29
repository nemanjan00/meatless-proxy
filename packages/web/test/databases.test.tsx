import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer, EMP } from '../src/mock/index.ts'
import { choose } from './choose.ts'

async function open() {
  const data = createMockDataLayer({ now: Date.now() })
  render(
    <MemoryRouter initialEntries={[`/employees/${EMP.billing}`]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { data, section: await screen.findByTestId('databases') }
}
const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

describe('an employee’s databases', () => {
  it('adds one from fields, after a test that refuses a login that may write, and removes it', async () => {
    const { data, section } = await open()
    const first = await within(section).findByTestId('database-analytics')
    expect(within(first).getByText('Postgres')).toBeInTheDocument()
    expect(within(first).getByText('3 saved queries')).toBeInTheDocument()

    press('Add database')
    await choose(await screen.findByLabelText(/^Type/), 'Redis')
    expect(screen.getByLabelText('Port')).toHaveAttribute('placeholder', '6379')
    type(/^Name/, 'Cache')
    type(/^Host/, 'cache.example.com')
    type(/^Username/, 'writer')
    type(/^Password/, 'p@s')
    press('Test connection')
    expect(await screen.findByRole('alert')).toHaveTextContent('only read-only logins are accepted')

    // Changing the connection takes back what was said about the one before.
    type(/^Username/, 'reader')
    expect(screen.queryByRole('alert')).toBeNull()
    press('Test connection')
    expect(await screen.findByText(/Connected to Redis/)).toBeInTheDocument()
    expect(screen.getByText('The login can only read.')).toBeInTheDocument()
    expect(await data.api.databases(EMP.billing)).toHaveLength(1)

    const create = vi.spyOn(data.api, 'createDatabase')
    press('Add database')
    const row = await within(section).findByTestId('database-cache')
    expect(create.mock.calls[0]![0]).toMatchObject({ engine: 'redis', url: 'redis://reader:p%40s@cache.example.com:6379/0' })
    expect(row).toHaveTextContent('cache.example.com:6379/0')

    fireEvent.click(within(row).getByRole('button', { name: 'Remove cache' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(within(section).queryByTestId('database-cache')).toBeNull())
  })

  it('takes a URL instead, hidden like a password', async () => {
    const { section } = await open()
    await within(section).findByTestId('database-analytics')
    press('Add database')
    await screen.findByLabelText(/^Type/)
    fireEvent.click(screen.getByRole('radio', { name: 'URL' }))
    expect(screen.getByLabelText(/^Connection URL/)).toHaveAttribute('type', 'password')
    expect(screen.queryByLabelText(/^Host/)).toBeNull()
    type(/^Name/, 'main')
    type(/^Connection URL/, 'postgres://reader:x@db.example.com:5432/main')
    press('Add database')
    expect(await within(section).findByTestId('database-main')).toHaveTextContent('db.example.com:5432/main')
  })

  it('says which field is wrong, and on edit keeps and tests the stored connection', async () => {
    const { data, section } = await open()
    fireEvent.click(await within(section).findByRole('button', { name: 'Edit analytics' }))
    const check = vi.spyOn(data.api, 'checkDatabase')
    const update = vi.spyOn(data.api, 'updateDatabase')
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }))
    expect(await screen.findByText(/Connected to PostgreSQL/)).toBeInTheDocument()
    expect(check).toHaveBeenCalledOnce()

    type(/^Host/, 'db.example.com')
    press('Save')
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the database.')
    type(/^Host/, '')
    type(/^What's in it/, 'Orders')
    press('Save')
    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { description: 'Orders' }))
  })
})
