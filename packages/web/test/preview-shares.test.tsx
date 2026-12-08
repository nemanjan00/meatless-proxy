import type { Me } from '@mp/api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { SES, createMockDataLayer } from '../src/mock/index.ts'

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

describe('shares of a port', () => {
  it("shares the port from the Preview tab with the app's own address to copy, and revokes it", async () => {
    const data = renderAt(`/sessions/${SES.pay123}?tab=preview`)
    const section = await screen.findByTestId('preview-shares')
    // The shares are their own query: wait for the empty list.
    expect(await within(section).findByText('Nothing shared.')).toBeInTheDocument()
    fireEvent.change(within(section).getByLabelText('Who it opens for'), { target: { value: 'company' } })
    fireEvent.click(within(section).getByRole('button', { name: /Share :5173/ }))
    const row = await within(section).findByTestId('preview-share')
    expect(row).toHaveTextContent('Everyone signed in')
    expect(row).toHaveTextContent(/-5173\.preview\.example\.com\//)
    expect(within(row).getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
    const [made] = await data.api.sessionShares(SES.pay123)
    expect(made).toMatchObject({ audience: 'company', status: 'active', port: 5173 })
    fireEvent.click(within(row).getByRole('button', { name: /Revoke/ }))
    await waitFor(() => expect(within(section).getByText('Nothing shared.')).toBeInTheDocument())
    expect((await data.api.sessionShares(SES.pay123))[0]!.status).toBe('revoked')
  })

  it('shows who a people share is for, by personal link, and takes one person off', async () => {
    const data = renderAt(`/sessions/${SES.pay123}?tab=preview`)
    const section = await screen.findByTestId('preview-shares')
    const me = await data.api.me()
    await data.api.createShare(SES.pay123, { port: 5173, audience: 'people', people: [me.contactId] })
    // Re-render the list: switch away and back is not needed, the mock list is read on load; trigger a share to reload.
    fireEvent.click(within(section).getByRole('button', { name: /Share :5173/ }))
    const link = await within(section).findByTestId('personal-link')
    expect(link).toHaveTextContent(/Shared with .+ via personal link/)
    fireEvent.click(within(link).getByRole('button', { name: /Take .+ off/ }))
    await waitFor(async () => {
      const [, people] = await data.api.sessionShares(SES.pay123)
      expect(people!.personal![0]!.revokedAt).toBeTruthy()
    })
  })

  it("a member's public share waits for approval; an admin's is active at once", async () => {
    const member = createMockDataLayer({ now: Date.now() })
    as('member')(member)
    const pending = await member.api.createShare(SES.pay123, { port: 5173, audience: 'public' })
    expect(pending.status).toBe('pending')
    await expect(member.api.approveShare(pending.id)).rejects.toThrow(/admins/)
    const admin = createMockDataLayer({ now: Date.now() })
    expect((await admin.api.createShare(SES.pay123, { port: 5173, audience: 'public' })).status).toBe('active')
  })

  it('Settings → Shares lists them for admins and approves a pending public share', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    // A pending one, as a member would share it.
    const me = data.api.me
    data.api.me = async () => ({ ...(await me()), access: 'member' })
    await data.api.createShare(SES.pay123, { port: 5173, audience: 'public' })
    data.api.me = me
    render(
      <MemoryRouter initialEntries={['/settings/shares']}>
        <App data={data} />
      </MemoryRouter>,
    )
    const page = await screen.findByTestId('shares-settings')
    expect(within(page).getByText(/Public shares \(no sign-in\) are allowed/)).toBeInTheDocument()
    expect(within(page).getByText('Waiting for approval', { selector: 'h3' })).toBeInTheDocument()
    fireEvent.click(within(page).getByRole('button', { name: /Approve/ }))
    await waitFor(async () => expect((await data.api.allShares()).shares[0]!.status).toBe('active'))
  })

  it('is admins-only in Settings', async () => {
    renderAt('/settings/shares', as('member'))
    expect(await screen.findByText('Only admins can see this.')).toBeInTheDocument()
  })
})
