import type { Access } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { createMockDataLayer, EMP } from '../src/mock/index.ts'

const layer = (access: Access = 'admin') => {
  const data = createMockDataLayer({ now: Date.now() })
  data.api.me = async () => ({ contactId: 'con_01JB0000000000000000000001', name: 'Ana Novak', access, via: 'session' })
  return data
}

function renderAt(path: string, access: Access = 'admin') {
  const data = layer(access)
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

const card = async (name: string) =>
  (await screen.findAllByTestId('integration-card')).find((c) => c.dataset.integration === name)!
const panelStep = (id: string) =>
  within(screen.getByTestId('setup-panel'))
    .getAllByTestId('setup-step')
    .find((s) => s.dataset.step === id)!

describe('employee page', () => {
  it('shows the profile, the SSH key and a card per integration with its state', async () => {
    renderAt(`/employees/${EMP.billing}`)
    expect(await screen.findByRole('heading', { level: 2, name: 'Billing Bot' })).toBeInTheDocument()
    const key = await screen.findByTestId('ssh-key')
    expect(within(key).getByText(/^ssh-ed25519 /)).toBeInTheDocument()
    expect(within(key).getByText(/^SHA256:/)).toBeInTheDocument()
    expect(within(key).getByRole('button', { name: 'Copy public key' })).toBeInTheDocument()
    expect((await card('slack')).querySelector('[data-state]')?.getAttribute('data-state')).toBe('connected')
    expect((await card('gitlab')).querySelector('[data-state]')?.getAttribute('data-state')).toBe('needs_attention')
    expect((await card('linear')).querySelector('[data-state]')?.getAttribute('data-state')).toBe('not_set_up')
    // Telegram is connected: privacy mode on is optional to change.
    expect((await card('telegram')).querySelector('[data-state]')?.getAttribute('data-state')).toBe('connected')
    expect(screen.getByText('How integrations work')).toBeInTheDocument()
  })

  it('walks through Telegram: the bot token checked, the webhook registered, privacy mode explained', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.support}?setup=telegram`)
    const panel = await screen.findByTestId('setup-panel')
    expect(within(panel).getByText('Telegram for Support Bot')).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: /Open BotFather/ })).toHaveAttribute('href', 'https://t.me/BotFather')
    const input = within(panelStep('bot')).getByLabelText(/Bot token/)
    expect(input).toHaveAttribute('type', 'password')
    await user.type(input, '123456:bad')
    await user.click(within(panelStep('bot')).getByRole('button', { name: 'Save and check' }))
    expect(await within(panelStep('bot')).findByRole('alert')).toHaveTextContent('Telegram rejected the bot token')
    await user.clear(input)
    await user.type(input, '123456:TESTfine')
    await user.click(within(panelStep('bot')).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(panelStep('bot').dataset.status).toBe('done'))
    expect(within(panelStep('bot')).queryByDisplayValue('123456:TESTfine')).toBeNull()
    expect(within(panelStep('webhook')).getByText(/\/webhooks\/telegram\//)).toBeInTheDocument()
    await user.click(within(panelStep('webhook')).getByRole('button', { name: 'Register webhook' }))
    await waitFor(() => expect(panelStep('webhook').dataset.status).toBe('done'))
    expect(within(panelStep('groups')).getAllByText(/setprivacy/).length).toBeGreaterThan(0)
    await user.click(within(panelStep('routing')).getByRole('button', { name: 'Add recommended trigger' }))
    await waitFor(() => expect(panelStep('routing').dataset.status).toBe('done'))
  })

  it('walks through WhatsApp: the number checked, its address and verify token to copy, who may write', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.support}?setup=whatsapp`)
    const panel = await screen.findByTestId('setup-panel')
    expect(within(panel).getByText('WhatsApp for Support Bot')).toBeInTheDocument()
    const number = within(panelStep('number')).getByLabelText(/Phone number ID/)
    await user.type(number, '+1 555 0100')
    await user.click(within(panelStep('number')).getByRole('button', { name: 'Save and check' }))
    expect(await within(panelStep('number')).findByRole('alert')).toHaveTextContent('digits only')
    await user.clear(number)
    await user.type(number, '100000000000001')
    await user.click(within(panelStep('number')).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(panelStep('number').dataset.status).toBe('done'))
    expect(within(panelStep('webhook')).getByText(/\/webhooks\/whatsapp\//)).toBeInTheDocument()
    expect(within(panelStep('webhook')).getByText('Verify token')).toBeInTheDocument()
    await user.click(within(panelStep('people')).getByRole('button', { expanded: false }))
    expect(within(panelStep('people')).getByText(/A name proves nothing/)).toBeInTheDocument()
    await user.click(within(panelStep('webhook')).getByRole('button', { name: 'Connect this number' }))
    await waitFor(() => expect(panelStep('webhook').dataset.status).toBe('done'))
  })

  it('walks through GitLab: checked steps, the SSH key added for you', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.billing}`)
    await user.click(await card('gitlab'))
    const panel = await screen.findByTestId('setup-panel')
    expect(within(panel).getByText('GitLab for Billing Bot')).toBeInTheDocument()
    expect(panelStep('token').dataset.status).toBe('warning')
    expect(within(panelStep('token')).getByText(/expires in 12 days/)).toBeInTheDocument()
    expect((await within(panelStep('projects')).findAllByText(/Developer is recommended/)).length).toBeGreaterThan(0)
    expect(panelStep('ssh-key').dataset.status).toBe('todo')
    await user.click(within(panelStep('ssh-key')).getByRole('button', { name: 'Add it for me' }))
    await waitFor(() => expect(panelStep('ssh-key').dataset.status).toBe('done'))
    expect(await screen.findByText(/Added the key to @billing-bot/)).toBeInTheDocument()
  })

  it('walks through GitHub: a token, the SSH key, and repositories added as projects', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/employees/${EMP.billing}?setup=github`)
    const panel = await screen.findByTestId('setup-panel')
    expect(within(panel).getByText('GitHub for Billing Bot')).toBeInTheDocument()
    expect(panelStep('token').dataset.status).toBe('todo')
    const input = within(panelStep('token')).getByLabelText(/Personal access token/)
    await user.type(input, 'github_pat_bad')
    await user.click(within(panelStep('token')).getByRole('button', { name: 'Save and check' }))
    expect(await within(panelStep('token')).findByRole('alert')).toHaveTextContent('GitHub rejected the token')
    await user.clear(input)
    await user.type(input, 'github_pat_fine')
    await user.click(within(panelStep('token')).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(panelStep('token').dataset.status).toBe('done'))
    await user.click(within(panelStep('ssh-key')).getByRole('button', { name: 'Add it for me' }))
    await waitFor(() => expect(panelStep('ssh-key').dataset.status).toBe('done'))
    const repos = within(panelStep('repositories'))
    expect(repos.getByText('example/widgets')).toBeInTheDocument()
    const calls: unknown[] = []
    const act = data.api.integrationAction
    data.api.integrationAction = async (...a) => {
      calls.push(a.slice(1))
      return act(...a)
    }
    await user.click(repos.getByRole('checkbox', { name: 'Select example/widgets' }))
    await user.click(repos.getByRole('button', { name: 'Add selected (1)' }))
    expect(await screen.findByText(/Added 1 project: example\/widgets/)).toBeInTheDocument()
    expect(calls).toEqual([['github', 'add-projects', { projects: ['example/widgets'] }]])
  })

  it('stores a token through the step form and shows why a bad one is refused', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.support}?setup=slack`)
    const panel = await screen.findByTestId('setup-panel')
    expect(within(panel).getByText('Slack for Support Bot')).toBeInTheDocument()
    const tokens = panelStep('tokens')
    const input = within(tokens).getByLabelText(/Bot User OAuth Token/)
    expect(input).toHaveAttribute('type', 'password')
    await user.type(input, 'xoxp-user')
    await user.click(within(tokens).getByRole('button', { name: 'Save and check' }))
    expect(await within(tokens).findByRole('alert')).toHaveTextContent('That isn’t a bot token')
    await user.clear(input)
    await user.type(input, 'xoxb-fine')
    await user.click(within(tokens).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(panelStep('tokens').dataset.status).toBe('done'))
    // Pasted values are never shown again.
    expect(within(panelStep('tokens')).queryByDisplayValue('xoxb-fine')).toBeNull()
    await user.click(within(panelStep('routing')).getByRole('button', { name: 'Add recommended trigger' }))
    await waitFor(() => expect(panelStep('routing').dataset.status).toBe('done'))
  })

  it('shows members the status read-only, with no forms or actions', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.billing}`, 'member')
    await screen.findByTestId('ssh-key')
    expect(screen.queryByRole('button', { name: 'Rotate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New employee' })).toBeNull()
    await user.click(await card('gitlab'))
    await screen.findByTestId('setup-panel')
    expect(screen.getByText(/Only admins can change it/)).toBeInTheDocument()
    expect(within(panelStep('ssh-key')).queryByRole('button', { name: 'Add it for me' })).toBeNull()
    expect(within(panelStep('token')).queryByRole('button', { name: 'Save and check' })).toBeNull()
  })

  it('rotates the SSH key after a confirmation that says what breaks', async () => {
    const user = userEvent.setup()
    renderAt(`/employees/${EMP.billing}`)
    const before = within(await screen.findByTestId('ssh-key')).getByText(/^ssh-ed25519 /).textContent
    await user.click(screen.getByRole('button', { name: 'Rotate' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/old key stops working/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Rotate key' }))
    await waitFor(() => expect(within(screen.getByTestId('ssh-key')).getByText(/^ssh-ed25519 /).textContent).not.toBe(before))
  })
})

describe('new employee dialog', () => {
  it('derives the handle, creates the employee and opens its page', async () => {
    const user = userEvent.setup()
    renderAt('/settings/employees')
    await user.click(await screen.findByRole('button', { name: 'New employee' }))
    const dialog = await screen.findByTestId('new-employee-dialog')
    await user.type(within(dialog).getByLabelText(/^Name/), 'Research Bot')
    expect(within(dialog).getByLabelText(/^Handle/)).toHaveValue('research-bot')
    await user.type(within(dialog).getByLabelText(/^Role/), 'Researcher')
    await user.click(within(dialog).getByRole('button', { name: 'Create employee' }))
    expect(await screen.findByText('Research Bot is ready.')).toBeInTheDocument()
    expect(await screen.findByTestId('integrations')).toBeInTheDocument()
    expect((await card('slack')).querySelector('[data-state]')?.getAttribute('data-state')).toBe('not_set_up')
  })

  it('refuses a taken handle and keeps the dialog open', async () => {
    const user = userEvent.setup()
    renderAt('/settings/employees')
    await user.click(await screen.findByRole('button', { name: 'New employee' }))
    const dialog = await screen.findByTestId('new-employee-dialog')
    await user.type(within(dialog).getByLabelText(/^Name/), 'Another')
    const handle = within(dialog).getByLabelText(/^Handle/)
    await user.clear(handle)
    await user.type(handle, 'billing-bot')
    await user.click(within(dialog).getByRole('button', { name: 'Create employee' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('@billing-bot is taken')
    expect(screen.getByTestId('new-employee-dialog')).toBeInTheDocument()
  })

  it('needs a name', async () => {
    const user = userEvent.setup()
    renderAt('/settings/employees')
    await user.click(await screen.findByRole('button', { name: 'New employee' }))
    const dialog = await screen.findByTestId('new-employee-dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Create employee' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Give it a name')
  })
})

describe('settings → employees', () => {
  it('edits the standing instructions, and the employee page shows them', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    const editor = await screen.findByTestId('employee-editor')
    const box = within(editor).getByLabelText(/^Instructions/)
    await user.clear(box)
    await user.type(box, 'Open a merge request for obvious bugs.')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect((await data.api.getRecord('employee', EMP.billing)).data.instructions).toBe(
        'Open a merge request for obvious bugs.',
      ),
    )
  })
})

describe('settings → employees: rename', () => {
  it('saves a new name', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    const editor = await screen.findByTestId('employee-editor')
    const box = within(editor).getByLabelText(/^Name/)
    await user.clear(box)
    await user.type(box, 'Ledger')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await data.api.getRecord('employee', EMP.billing)).data.name).toBe('Ledger'))
  })
})

describe('settings → employees: title', () => {
  it('saves its title on its contact, and the employee page shows it', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    // The editor follows the current employee, which loads on its own: wait for Billing Bot's, then for its contact.
    await waitFor(() => expect(within(screen.getByTestId('employee-editor')).getByLabelText(/^Name/)).toHaveValue('Billing Bot'))
    const editor = screen.getByTestId('employee-editor')
    const box = within(editor).getByLabelText(/^Title/)
    await waitFor(() => expect(box).toBeEnabled())
    await user.clear(box)
    await user.type(box, 'Code reviewer')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    const contactId = (await data.api.getRecord('employee', EMP.billing)).data.contactId as string
    await waitFor(async () => expect((await data.api.getRecord('contact', contactId)).data.role).toBe('Code reviewer'))
  })
})

describe('settings → employees: 👀 on pickup', () => {
  it('turns the Slack pickup reaction off', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    const editor = await screen.findByTestId('employee-editor')
    const toggle = within(editor).getByRole('switch', { name: /👀 on pickup/ })
    expect(toggle).toBeChecked()
    await user.click(toggle)
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await data.api.getRecord('employee', EMP.billing)).data.ackReaction).toBe(false))
  })
})

describe('settings → employees: secrets in environments', () => {
  it('saves the secret names, dropping what is not a name', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    const editor = await screen.findByTestId('employee-editor')
    await user.type(within(editor).getByLabelText(/Secrets in environments/), 'NPM_TOKEN, PYPI_TOKEN not-a-name NPM_TOKEN')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect((await data.api.getRecord('employee', EMP.billing)).data.envSecrets).toEqual(['NPM_TOKEN', 'PYPI_TOKEN']),
    )
  })
})

describe('settings → employees: watched channels', () => {
  it('adds a Slack channel with when to get involved, drops empty rows, and saves', async () => {
    const user = userEvent.setup()
    const data = renderAt('/settings/employees')
    const editor = await screen.findByTestId('employee-editor')
    const add = within(editor).getByRole('button', { name: /Watch a channel/ })
    await user.click(add)
    await user.type(within(editor).getByLabelText('Channel 1'), '#bugs')
    await user.type(within(editor).getByLabelText('Channel 1: when to get involved'), 'bug reports from support')
    expect(within(editor).getByText(/Invite its Slack app to the channel/)).toBeInTheDocument()
    // An empty row isn't saved; a removed one is gone.
    await user.click(add)
    await user.click(add)
    await user.type(within(editor).getByLabelText('Channel 3'), 'C0TEST0001')
    await user.click(within(editor).getByRole('button', { name: 'Stop watching channel 3' }))
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect((await data.api.getRecord('employee', EMP.billing)).data.watch).toEqual([
        { source: 'slack', channel: 'bugs', when: 'bug reports from support' },
      ]),
    )
  })
})

describe('settings → integrations', () => {
  it('is an overview that links to each employee’s guided setup', async () => {
    renderAt('/settings/integrations')
    const rows = await screen.findAllByTestId('integrations-row')
    expect(rows.length).toBeGreaterThanOrEqual(3)
    const billing = rows.find((r) => within(r).queryByText('Billing Bot'))!
    const link = within(billing)
      .getAllByRole('link')
      .find((a) => a.getAttribute('href')?.includes('setup=gitlab'))
    expect(link?.getAttribute('href')).toBe(`/employees/${EMP.billing}?setup=gitlab`)
  })
})
