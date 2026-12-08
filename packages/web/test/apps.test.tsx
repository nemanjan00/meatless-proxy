import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer } from '../src/mock/index.ts'

function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { ...utils, data }
}

describe('Apps', () => {
  it('the launcher: a tile opens the app in a new tab, ⋯ goes to its page', async () => {
    renderAt('/apps')
    const tiles = await screen.findAllByTestId('app-tile')
    expect(tiles).toHaveLength(4)
    const open = screen.getByRole('link', { name: 'Open lunch-poll' })
    expect(open).toHaveAttribute('href', 'https://lunch-poll.apps.example.com/')
    expect(open).toHaveAttribute('target', '_blank')
    expect(within(tiles[0]!).getByRole('button', { name: 'More for lunch-poll' })).toBeInTheDocument()
    // The status says what it means, in words.
    expect(within(screen.getByTestId('app-list')).getByText('Asleep')).toBeInTheDocument()
  })

  it('Mine and the search narrow the launcher', async () => {
    renderAt('/apps')
    await screen.findAllByTestId('app-tile')
    fireEvent.click(screen.getByRole('button', { name: 'Mine' }))
    // Ana (the mock's viewer) owns three of the four.
    await waitFor(() => expect(screen.getAllByTestId('app-tile')).toHaveLength(3))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search apps' }), { target: { value: 'standup' } })
    await waitFor(() => expect(screen.getAllByTestId('app-tile')).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search apps' }), { target: { value: 'nothing like it' } })
    expect(await screen.findByText('You don’t own any apps that match.')).toBeInTheDocument()
  })

  it('Manage lists every app as a row with its own Open ↗', async () => {
    renderAt('/apps?view=manage')
    const manage = await screen.findByTestId('app-manage')
    const rows = within(manage).getAllByTestId('app-row')
    expect(rows).toHaveLength(4)
    const open = within(manage).getAllByTestId('open-app')
    expect(open).toHaveLength(4)
    expect(open[0]).toHaveAttribute('target', '_blank')
    expect(within(manage).getByText('No maintainers')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Launcher/ }))
    expect(await screen.findAllByTestId('app-tile')).toHaveLength(4)
  })

  it("an app's page: a header with what it is and whether it's up, Open ↗, and the tabs in order", async () => {
    renderAt('/apps/standup-notes')
    const header = await screen.findByTestId('app-header')
    expect(within(header).getByRole('heading', { name: 'standup-notes' })).toBeInTheDocument()
    expect(within(header).getByText(/Asleep: wakes up when someone opens it/)).toBeInTheDocument()
    for (const l of screen.getAllByRole('link', { name: 'Open standup-notes' })) expect(l).toHaveAttribute('target', '_blank')
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual([
      'Overview',
      'Releases',
      'Logs',
      'Data',
      'Settings',
      'Sharing',
    ])
    const props = screen.getByTestId('app-properties')
    expect(within(props).getByText('Support Bot')).toBeInTheDocument()
    expect(within(props).getByText('Infra Bot')).toBeInTheDocument()
  })

  it('releases: a failed one opens its log; Roll back asks first', async () => {
    renderAt('/apps/lunch-poll?tab=releases')
    const list = await screen.findByTestId('app-releases')
    const releases = within(list).getAllByTestId('app-release')
    expect(releases).toHaveLength(4)
    fireEvent.click(within(releases[0]!).getByRole('button', { name: /Log/ }))
    expect(await within(releases[0]!).findByText(/nothing answered on port 3000/, { selector: 'pre' })).toBeInTheDocument()
    fireEvent.click(within(releases[2]!).getByRole('button', { name: /Roll back/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Roll back to v2?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }))
    await waitFor(() => expect(within(screen.getAllByTestId('app-release')[2]!).getByText('Serving')).toBeInTheDocument())
  })

  it('settings: variables as rows; a bad name stops the save', async () => {
    renderAt('/apps/lunch-poll?tab=settings')
    const form = await screen.findByTestId('app-settings')
    expect(within(form).getByDisplayValue('NODE_ENV')).toBeInTheDocument()
    fireEvent.click(within(form).getByRole('button', { name: /Add a variable/ }))
    const names = within(form).getAllByRole('textbox', { name: 'Variable name' })
    fireEvent.change(names[1]!, { target: { value: '1BAD' } })
    expect(within(form).getByText(/can’t be a name/)).toBeInTheDocument()
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeDisabled()
    fireEvent.change(names[1]!, { target: { value: 'POLL_DAY' } })
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('secret config vars: an employee’s waits to be allowed; a new one never shows its value', async () => {
    renderAt('/apps/lunch-poll?tab=settings')
    const vars = await screen.findByTestId('app-config-vars')
    expect(within(vars).getByText('OPENAI_API_KEY')).toBeInTheDocument()
    expect(within(vars).getByText('Waiting for you')).toBeInTheDocument()
    fireEvent.click(within(vars).getByRole('button', { name: /Allow/ }))
    await waitFor(() => expect(within(vars).queryByText('Waiting for you')).toBeNull())
    fireEvent.change(within(vars).getByRole('textbox', { name: 'Secret var name' }), { target: { value: 'stripe key' } })
    fireEvent.change(within(vars).getByLabelText('Secret var value'), { target: { value: 'sk-test' } })
    fireEvent.click(within(vars).getByRole('button', { name: 'Add' }))
    expect(await within(vars).findByText('STRIPE_KEY')).toBeInTheDocument()
    expect(vars.textContent).not.toContain('sk-test')
  })

  it('auto-deploy is its own switch, saved on its own', async () => {
    renderAt('/apps/lunch-poll?tab=settings')
    const section = await screen.findByTestId('app-auto-deploy')
    expect(within(section).getByRole('switch')).toBeChecked()
    expect(within(section).queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.click(within(section).getByRole('switch'))
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(within(section).queryByRole('button', { name: 'Save' })).toBeNull())
    expect(within(section).getByRole('switch')).not.toBeChecked()
  })

  it('deleting asks in a dialog, never the browser’s confirm', async () => {
    renderAt('/apps/expense-check?tab=settings')
    const form = await screen.findByTestId('app-settings')
    fireEvent.click(within(form).getByRole('button', { name: /Delete app/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Delete expense-check?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete app' }))
    expect(await screen.findAllByTestId('app-tile')).toHaveLength(3)
  })

  it('an app with nobody to deploy it says so, and how to fix it', async () => {
    renderAt('/apps/expense-check')
    const note = await screen.findByTestId('app-no-maintainers')
    fireEvent.click(within(note).getByRole('button', { name: 'Add a maintainer' }))
    expect(await screen.findByTestId('app-maintainers')).toBeInTheDocument()
  })
})
