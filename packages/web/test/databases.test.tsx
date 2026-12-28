import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer, EMP } from '../src/mock/index.ts'

describe('an employee’s databases', () => {
  it('lists them, refuses a login that may write, adds one that reads, and removes it', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    render(
      <MemoryRouter initialEntries={[`/employees/${EMP.billing}`]}>
        <App data={data} />
      </MemoryRouter>,
    )
    const section = await screen.findByTestId('databases')
    const first = await within(section).findByTestId('database-analytics')
    expect(within(first).getByText('Postgres')).toBeInTheDocument()
    expect(within(first).getByText('3 saved queries')).toBeInTheDocument()

    fireEvent.click(within(section).getByRole('button', { name: 'Add database' }))
    const url = await screen.findByLabelText(/^Connection URL/)
    expect(url).toHaveAttribute('type', 'password')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Cache' } })
    fireEvent.change(url, { target: { value: 'redis://writer:fake@cache.example.com:6379/0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add database' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('only read-only logins are accepted')

    fireEvent.change(url, { target: { value: 'redis://reader:fake@cache.example.com:6379/0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add database' }))
    const row = await within(section).findByTestId('database-cache')
    expect(row).toHaveTextContent('cache.example.com:6379/0')
    expect(section).not.toHaveTextContent('fake')

    fireEvent.click(within(row).getByRole('button', { name: 'Remove cache' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(within(section).queryByTestId('database-cache')).toBeNull())
    expect((await data.api.databases(EMP.billing)).map((d) => d.name)).toEqual(['analytics'])
  })
})
