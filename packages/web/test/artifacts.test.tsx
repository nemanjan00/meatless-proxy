import { artifactIdOfLink, artifactLinksIn, type Me, type Message } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { ARTIFACT_FRAME_SANDBOX } from '../src/components/artifacts.tsx'
import { MessageItem } from '../src/components/chat-message.tsx'
import { TooltipProvider } from '../src/components/ui/tooltip.tsx'
import { DataProvider } from '../src/lib/api.tsx'
import { createMockDataLayer, mockId } from '../src/mock/index.ts'

type Layer = ReturnType<typeof createMockDataLayer>

function renderAt(path: string, tweak?: (data: Layer) => void) {
  const data = createMockDataLayer({ now: Date.now() })
  tweak?.(data)
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { ...utils, data }
}

const as = (access: Me['access']) => (data: Layer) => {
  data.api.me = async () => ({ contactId: 'con_01JB0000000000000000000001', name: 'Ana Novak', access, via: 'session' })
}

const DASHBOARD = mockId('art', 1)

describe('artifact links', () => {
  it('finds artifact ids in links and text', () => {
    expect(artifactIdOfLink(`https://mp.example.com/a/${DASHBOARD}`)).toBe(DASHBOARD)
    expect(artifactIdOfLink(`/a/${DASHBOARD}?v=2`)).toBe(DASHBOARD)
    expect(artifactIdOfLink('/sessions/ses_1')).toBeNull()
    expect(artifactLinksIn(`See https://mp.example.com/a/${DASHBOARD} and /a/${DASHBOARD}, or /a/art_ABC.`)).toEqual([
      DASHBOARD,
      'art_ABC',
    ])
    expect(artifactLinksIn('lunch anyone?')).toEqual([])
  })
})

describe('the Artifacts gallery', () => {
  it('lists title, owner, updated and who can see, and filters', async () => {
    renderAt('/artifacts')
    const rows = await screen.findAllByTestId('artifact-row')
    expect(rows).toHaveLength(3)
    const first = rows[0]!
    expect(within(first).getByText('Support dashboard, week 41')).toBeInTheDocument()
    expect(within(first).getByText('Billing Bot')).toBeInTheDocument()
    expect(within(first).getByText('v3')).toBeInTheDocument()
    expect(within(first).getByTitle(/Ana Novak, #billing/)).toBeInTheDocument()
    expect(within(rows[1]!).getByTitle('Everyone signed in')).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Filter artifacts'), 'policy')
    expect(screen.getAllByTestId('artifact-row')).toHaveLength(1)
    await userEvent.clear(screen.getByLabelText('Filter artifacts'))
    await userEvent.type(screen.getByLabelText('Filter artifacts'), 'zzz')
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument()
  })
})

describe('an artifact', () => {
  it('shows the page in a sandboxed frame, never same-origin, with its versions and properties', async () => {
    renderAt(`/a/${DASHBOARD}`)
    const frame = await screen.findByTestId('artifact-frame')
    expect(frame.getAttribute('sandbox')).toBe(ARTIFACT_FRAME_SANDBOX)
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(frame.getAttribute('src')).toMatch(/^data:text\/html/)
    expect(decodeURIComponent(frame.getAttribute('src')!)).toContain('Version 3')
    const props = screen.getByTestId('artifact-properties')
    expect(within(props).getByText('Billing Bot')).toBeInTheDocument()
    expect(within(props).getByText(/v3 · 2 files/)).toBeInTheDocument()
    expect(within(props).getByText('The session that made it')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open in new tab' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
    expect(screen.getByLabelText('Version')).toBeInTheDocument()
  })

  it('a version picked loads that version', async () => {
    renderAt(`/a/${DASHBOARD}`)
    await screen.findByTestId('artifact-frame')
    await userEvent.click(screen.getByLabelText('Version'))
    await userEvent.click(await screen.findByRole('option', { name: 'v1' }))
    await waitFor(() =>
      expect(decodeURIComponent(screen.getByTestId('artifact-frame').getAttribute('src')!)).toContain('Version 1'),
    )
  })

  it('the share dialog shares with everyone, records it, and approves a public link', async () => {
    renderAt(`/a/${DASHBOARD}`)
    await screen.findByTestId('artifact-frame')
    await userEvent.click(screen.getByRole('button', { name: /Share/ }))
    const dialog = await screen.findByTestId('share-dialog')
    expect(within(dialog).getByText('#billing')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('switch', { name: 'Everyone signed in' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove #billing' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).not.toBeInTheDocument())
    const props = screen.getByTestId('artifact-properties')
    expect(within(props).getByTitle('Everyone signed in')).toBeInTheDocument()
    const history = within(props).getByTestId('sharing-history')
    expect(within(history).getByText(/shared it with everyone/)).toBeInTheDocument()
    expect(within(history).getByText(/stopped sharing it with #billing/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Share/ }))
    const again = await screen.findByTestId('share-dialog')
    await userEvent.click(within(again).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(within(again).getByText(/artifacts\.preview\.example\.com/)).toBeInTheDocument())
  })

  it('without the right to manage it there is no Share button', async () => {
    renderAt(`/a/${DASHBOARD}`, (data) => {
      as('viewer')(data)
      const get = data.api.artifact.bind(data.api)
      data.api.artifact = async (id) => ({ ...(await get(id)), canManage: false, canApprovePublic: false })
    })
    await screen.findByTestId('artifact-frame')
    expect(screen.queryByRole('button', { name: /Share/ })).not.toBeInTheDocument()
  })

  it('an artifact you may not see says so', async () => {
    renderAt('/a/art_NOPE')
    expect(await screen.findByText("This artifact doesn't exist, or it isn't shared with you.")).toBeInTheDocument()
  })

  it('the session that made it lists it', async () => {
    renderAt(`/sessions/${mockId('ses', 1)}`)
    const list = await screen.findByTestId('session-artifacts')
    expect(within(list).getByText('Support dashboard, week 41')).toBeInTheDocument()
  })
})

describe('artifact links in chat', () => {
  const message = (text: string): Message =>
    ({
      kind: 'message',
      id: 'msg_1',
      key: null,
      version: 1,
      createdAt: '2026-01-01T10:00:00Z',
      updatedAt: '2026-01-01T10:00:00Z',
      data: {
        channelId: 'chn_1',
        threadId: null,
        author: { type: 'session', id: 'ses_1', name: 'Billing Bot#report' },
        text,
        tags: [],
        createdAt: '2026-01-01T10:00:00Z',
      },
    }) as unknown as Message

  it('a message with an artifact link shows a preview card', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    render(
      <MemoryRouter>
        <DataProvider value={data}>
          <TooltipProvider>
            <MessageItem m={message(`Here it is: https://mp.example.com/a/${DASHBOARD}`)} />
          </TooltipProvider>
        </DataProvider>
      </MemoryRouter>,
    )
    const card = await screen.findByTestId('artifact-card')
    expect(within(card).getByText('Support dashboard, week 41')).toBeInTheDocument()
    expect(card.getAttribute('href')).toBe(`/a/${DASHBOARD}`)
  })

  it('a link to an artifact you may not see stays a plain link', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    render(
      <MemoryRouter>
        <DataProvider value={data}>
          <TooltipProvider>
            <MessageItem m={message('Here: https://mp.example.com/a/art_NOPE')} />
          </TooltipProvider>
        </DataProvider>
      </MemoryRouter>,
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByTestId('artifact-card')).not.toBeInTheDocument()
  })
})
