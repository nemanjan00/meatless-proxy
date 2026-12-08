import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { integrationOf } from '../src/components/secrets-settings.tsx'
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

describe('Settings → Secrets', () => {
  it('groups secrets by who may use them, integrations on their own', async () => {
    renderAt('/settings/secrets')
    const company = await screen.findByTestId('secrets-company')
    expect(within(company).getByText('NPM_TOKEN')).toBeInTheDocument()
    // The Slack bot token is the Slack integration's, even though it is company-wide.
    expect(within(company).queryByText('SLACK_BOT_TOKEN')).toBeNull()
    const integrations = screen.getByTestId('secrets-integrations')
    expect(within(integrations).getByText('SLACK_BOT_TOKEN')).toBeInTheDocument()
    expect(within(integrations).getByText('MCP_DOCS_TOKEN')).toBeInTheDocument()
    // One group per employee, with what its environments may use.
    const groups = within(screen.getByTestId('secrets-employees')).getAllByTestId('secrets-employee')
    const infra = groups.find((g) => within(g).queryByText('Infra Bot'))!
    expect(within(infra).getByText('NPM_TOKEN')).toBeInTheDocument()
    expect(screen.getByTestId('secrets-projects')).toHaveTextContent('GITHUB_DEPLOY_KEY')
    // Where a secret is used: the environments that may use it, the apps that read it.
    expect(within(company).getByTitle(/Allowed in the environments of Infra Bot/)).toBeInTheDocument()
    expect(await within(company).findByTitle(/Read by lunch-poll/)).toBeInTheDocument()
    // Each app's own secret config vars, with the ones waiting to be allowed.
    expect(await screen.findByTestId('secrets-apps')).toHaveTextContent('MAPS_KEY')
  })

  it('the pasted keys come first, with how many wait', async () => {
    renderAt('/settings/secrets')
    const pasted = await screen.findByTestId('pasted-keys')
    expect(within(pasted).getByText(/waiting/)).toBeInTheDocument()
    expect(within(pasted).getAllByTestId('pasted-key').length).toBeGreaterThan(0)
  })

  it('search and the scope chips narrow it; nothing matching says so', async () => {
    renderAt('/settings/secrets')
    await screen.findByTestId('secrets-company')
    fireEvent.click(screen.getByRole('button', { name: 'Integrations' }))
    expect(screen.queryByTestId('secrets-company')).toBeNull()
    expect(screen.getByTestId('secrets-integrations')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search secrets' }), { target: { value: 'zendesk' } })
    await waitFor(() => expect(screen.getAllByTestId('secret-row')).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search secrets' }), { target: { value: 'nothing-like-it' } })
    expect(await screen.findByText('No secrets match.')).toBeInTheDocument()
  })

  it('replaces a value under the same name and scope, never showing it', async () => {
    const { data } = renderAt('/settings/secrets')
    const company = await screen.findByTestId('secrets-company')
    const row = within(company)
      .getAllByTestId('secret-row')
      .find((r) => within(r).queryByText('NPM_TOKEN'))!
    fireEvent.pointerDown(within(row).getByTestId('row-actions-menu'), { button: 0, pointerType: 'mouse' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /Replace value/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Replace NPM_TOKEN')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Secret name')).toBeNull()
    fireEvent.change(within(dialog).getByLabelText('Secret value'), { target: { value: 'sk-test-2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const all = await data.api.secrets()
    expect(all.filter((s) => s.name === 'NPM_TOKEN')).toHaveLength(1)
    expect(JSON.stringify(all)).not.toContain('sk-test-2')
  })

  it('knows the integrations’ credentials by name', () => {
    expect(integrationOf('SLACK_BOT_TOKEN')).toBe('Slack')
    expect(integrationOf('GITLAB_WEBHOOK_SECRET')).toBe('GitLab')
    expect(integrationOf('MCP_DOCS_TOKEN')).toBe('MCP: docs')
    expect(integrationOf('NPM_TOKEN')).toBeUndefined()
  })
})
