import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { expiresPhrase } from '../src/lib/format.ts'
import { CON, createMockApi, createMockDb, createMockLive, EMP } from '../src/mock/index.ts'

const ADMIN = { id: CON.ana, name: 'Ana Novak', access: 'admin' as const }
const HOUR = 3_600_000

function renderAt(path: string, seed?: (db: ReturnType<typeof createMockDb>) => void) {
  const db = createMockDb({ now: Date.now() })
  seed?.(db)
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={{ api: createMockApi(db, { me: ADMIN }), live: createMockLive(db.now), mock: true }} />
    </MemoryRouter>,
  )
  return db
}

describe('expiring files under /tmp', () => {
  it('phrases the time left', () => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    const at = (ms: number) => new Date(now + ms).toISOString()
    expect(expiresPhrase(at(3 * 24 * HOUR - 1000), now)).toBe('expires in 3 days')
    expect(expiresPhrase(at(30 * HOUR), now)).toBe('expires in 30 hours')
    expect(expiresPhrase(at(HOUR), now)).toBe('expires in an hour')
    expect(expiresPhrase(at(60_000), now)).toBe('expires in a minute')
    expect(expiresPhrase(at(5 * 60_000), now)).toBe('expires in 5 minutes')
    expect(expiresPhrase(at(-HOUR), now)).toBe('expires soon')
    expect(expiresPhrase(undefined, now)).toBe('')
  })

  it('shows when a tmp file expires, in the list and on the file', async () => {
    renderAt(`/files?employee=${EMP.billing}&path=/tmp/open-invoices.csv`)
    // A link to a file opens the folders on the way to it.
    const list = await screen.findByTestId('file-list')
    const row = await within(list).findByRole('treeitem', { name: /open-invoices\.csv/ })
    expect(within(row).getByTestId('file-expiry')).toHaveTextContent('in 3 days')
    expect(within(await screen.findByTestId('file-meta')).getByTestId('file-expiry')).toHaveTextContent('expires in 3 days')
  })

  it('shows no expiry for files elsewhere', async () => {
    renderAt(`/files?employee=${EMP.billing}&path=/notes/pay-123.md`)
    expect(await screen.findByTestId('file-meta')).toHaveTextContent('Markdown')
    expect(screen.queryByTestId('file-expiry')).not.toBeInTheDocument()
  })
})
