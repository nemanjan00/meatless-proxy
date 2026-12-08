import { type ArtifactRpc, artifactIdOfLink, artifactLinksIn, type Me, type Message } from '@mp/api'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { ARTIFACT_FRAME_SANDBOX, ArtifactFrame } from '../src/components/artifacts.tsx'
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
const FORM = mockId('art', 7)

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
    expect(rows).toHaveLength(7)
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

describe('the gallery cards', () => {
  it('show a type badge and the picture of the page, or a drawn thumbnail while there is none', async () => {
    renderAt('/artifacts')
    const rows = await screen.findAllByTestId('artifact-row')
    const badges = rows.map((r) => within(r).getByTestId('kind-badge').textContent)
    expect(badges).toEqual(['Page', 'Document', 'File', 'Data', 'Sheet', 'Slides', 'Form'])
    // The mock has pictures for the page and the dashboard; the others draw their kind.
    const pictured = rows.map((r) => !!within(r).queryByTestId('artifact-thumb-image'))
    expect(pictured).toEqual([true, false, false, true, false, false, false])
    for (const r of rows.filter((_, i) => !pictured[i])) expect(within(r).getByTestId('artifact-thumb')).toBeInTheDocument()
    expect(within(rows[6]!).getByRole('img', { name: 'Form thumbnail' })).toBeInTheDocument()
    expect(within(rows[0]!).getByRole('img', { name: 'Page preview' })).toHaveAttribute(
      'src',
      expect.stringMatching(/^data:image/),
    )
  })

  it('fall back to the drawn thumbnail when the picture does not load', async () => {
    renderAt('/artifacts')
    const rows = await screen.findAllByTestId('artifact-row')
    const img = within(rows[0]!).getByTestId('artifact-thumb-image')
    fireEvent.error(img)
    expect(within(rows[0]!).queryByTestId('artifact-thumb-image')).toBeNull()
    expect(within(rows[0]!).getByRole('img', { name: 'Page thumbnail' })).toBeInTheDocument()
  })
})

describe('the runtime bridge in the frame', () => {
  const send = (source: MessageEventSource | null, data: unknown, origin = 'null') =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source, origin }))
    })

  it('relays only its own page’s messages, for its own artifact, and answers the page', async () => {
    const calls: { id: string; rpc: ArtifactRpc }[] = []
    renderAt(`/a/${FORM}`, (data) => {
      const rpc = data.api.artifactRpc.bind(data.api)
      data.api.artifactRpc = (async (id: string, call: ArtifactRpc) => {
        calls.push({ id, rpc: call })
        return rpc(id, call)
      }) as typeof data.api.artifactRpc
    })
    const frame = (await screen.findByTestId('artifact-frame')) as HTMLIFrameElement
    const win = frame.contentWindow!
    const posted = vi.spyOn(win, 'postMessage').mockImplementation(() => {})

    // Another window (a popup, another frame) is ignored, whatever it asks.
    await send(window, { vegan: 1, id: 'x1', op: 'hello' })
    // A different origin than the opaque page is ignored too.
    await send(win, { vegan: 1, id: 'x2', op: 'hello' }, 'https://evil.example.com')
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual([])

    await send(win, { vegan: 1, id: 'h1', op: 'hello', args: { artifactId: 'art_OTHER' } })
    await waitFor(() => expect(posted).toHaveBeenCalledWith(expect.objectContaining({ vegan: 1, id: 'h1', ok: true }), '*'))
    expect(calls).toEqual([{ id: FORM, rpc: { op: 'hello', args: { artifactId: 'art_OTHER' } } }])
    const hello = posted.mock.calls.find(([m]) => (m as { id?: string }).id === 'h1')![0] as { result: { viewer: unknown } }
    expect(hello.result.viewer).toMatchObject({ name: 'Ana Novak' })
    // After hello, the page learns the theme.
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ vegan: 1, event: 'theme' }), '*')

    await send(win, { vegan: 1, id: 'q1', op: 'db.query', args: { collection: 'submissions' } })
    await waitFor(() => expect(posted).toHaveBeenCalledWith(expect.objectContaining({ id: 'q1', ok: true }), '*'))
    const q = posted.mock.calls.find(([m]) => (m as { id?: string }).id === 'q1')![0] as { result: { docs: unknown[] } }
    expect(q.result.docs).toHaveLength(3)

    // A malformed request gets an error, and never reaches the API.
    const before = calls.length
    await send(win, { vegan: 1, id: 'b1', op: 'db.set', args: { collection: 'submissions', value: 'nope' } })
    await waitFor(() =>
      expect(posted).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'b1', ok: false, error: expect.objectContaining({ code: 'bad_request' }) }),
        '*',
      ),
    )
    expect(calls.length).toBe(before)

    // An API refusal reaches the page as an error.
    await send(win, { vegan: 1, id: 'f1', op: 'files.list' })
    await waitFor(() =>
      expect(posted).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'f1', ok: false, error: expect.objectContaining({ code: 'denied' }) }),
        '*',
      ),
    )
  })
})

describe('a new version while the frame shows the latest', () => {
  it('asks the page for its state, reloads it, and hands the state to the new page', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    let opens = 0
    const open = data.api.openArtifact.bind(data.api)
    data.api.openArtifact = async (id, body) => {
      opens++
      return open(id, body)
    }
    const art = { id: FORM, title: 'Team offsite sign-up', viewable: true }
    const ui = (latest: number) => (
      <MemoryRouter>
        <DataProvider value={data}>
          <ArtifactFrame artifact={art} latest={latest} />
        </DataProvider>
      </MemoryRouter>
    )
    const { rerender } = render(ui(1))
    const frame = (await screen.findByTestId('artifact-frame')) as HTMLIFrameElement
    const win = frame.contentWindow!
    const posted = vi.spyOn(win, 'postMessage').mockImplementation((m: unknown) => {
      const msg = m as { event?: string; id?: string }
      // The page answers the host's snapshot request.
      if (msg.event === 'hot.snapshot')
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { vegan: 1, id: msg.id, op: 'hot.snapshot', args: { data: { step: 2 } } },
            source: win,
            origin: 'null',
          }),
        )
    })
    window.dispatchEvent(new MessageEvent('message', { data: { vegan: 1, id: 'h1', op: 'hello' }, source: win, origin: 'null' }))
    await waitFor(() => expect(posted).toHaveBeenCalledWith(expect.objectContaining({ id: 'h1', ok: true }), '*'))
    expect(opens).toBe(1)
    rerender(ui(2))
    await waitFor(() => expect(opens).toBe(2), { timeout: 5000 })
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ event: 'hot.snapshot' }), '*')
    // The reloaded page says hello: it gets the state it had.
    const now = (screen.getByTestId('artifact-frame') as HTMLIFrameElement).contentWindow!
    const posted2 = now === win ? posted : vi.spyOn(now, 'postMessage').mockImplementation(() => {})
    window.dispatchEvent(new MessageEvent('message', { data: { vegan: 1, id: 'h2', op: 'hello' }, source: now, origin: 'null' }))
    await waitFor(() =>
      expect(posted2).toHaveBeenCalledWith(expect.objectContaining({ event: 'hot.data', data: { step: 2 } }), '*'),
    )
  }, 10_000)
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

  it('the share dialog shares with everyone, records it, copies either link, and makes a public link', async () => {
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
    // Copy link: the artifact alone by default; with the switch, the dashboard view (remembered).
    const link = within(again).getByTestId('share-link-url')
    expect(link).toHaveTextContent(`https://artifacts.preview.example.com/${DASHBOARD}`)
    await userEvent.click(within(again).getByRole('switch', { name: 'Show vegan around it' }))
    expect(link).toHaveTextContent(`/a/${DASHBOARD}`)
    expect(window.localStorage.getItem('vegan.artifacts.linkWithDashboard')).toBe('1')
    await userEvent.click(within(again).getByRole('switch', { name: 'Show vegan around it' }))
    // Anyone with the link: made at once, with its own copy button.
    expect(within(again).getByText('Anyone with the link can view, without signing in.')).toBeInTheDocument()
    await userEvent.click(within(again).getByRole('button', { name: 'Create link' }))
    await waitFor(() =>
      expect(within(again).getByTestId('public-link-url')).toHaveTextContent(/artifacts\.preview\.example\.com\/p\//),
    )
    expect(within(again).getByText(/0 views/)).toBeInTheDocument()
    expect(within(again).getByRole('button', { name: 'Copy public link' })).toBeInTheDocument()
  })

  it('explains when public links are off', async () => {
    renderAt(`/a/${DASHBOARD}`, (data) => {
      const get = data.api.artifact.bind(data.api)
      data.api.artifact = async (id) => ({ ...(await get(id)), public: { enabled: false } })
    })
    await screen.findByTestId('artifact-frame')
    await userEvent.click(screen.getByRole('button', { name: /Share/ }))
    const dialog = await screen.findByTestId('share-dialog')
    expect(within(dialog).getByText(/Public links are off in this deployment/)).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Create link' })).not.toBeInTheDocument()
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

  it('shows its capabilities, and its data to managers: a form’s submissions as a table with a CSV download', async () => {
    renderAt(`/a/${FORM}`)
    await screen.findByTestId('artifact-frame')
    const props = screen.getByTestId('artifact-properties')
    const chips = within(props).getByTestId('capability-chips')
    expect(within(chips).getByText('Database')).toBeInTheDocument()
    expect(within(chips).getByText('Questions')).toBeInTheDocument()
    const data = within(props).getByTestId('artifact-data')
    await userEvent.click(within(data).getByRole('button', { name: /submissions/ }))
    const dialog = await screen.findByTestId('collection-dialog')
    const table = await within(dialog).findByTestId('collection-table')
    expect(within(table).getByText('Dana Ruiz', { selector: 'td[title]' })).toBeInTheDocument()
    expect(within(table).getAllByRole('row')).toHaveLength(4)
    expect(within(table).getByText('diet')).toBeInTheDocument()
    const csv = within(dialog).getByRole('link', { name: /Download CSV/ })
    expect(decodeURIComponent(csv.getAttribute('href')!)).toContain('Bo Park')
  })

  it('the share dialog says what the page may do, and offers personal links when there are some', async () => {
    renderAt(`/a/${FORM}`, (data) => {
      const get = data.api.artifact.bind(data.api)
      data.api.artifact = async (id) => {
        const a = await get(id)
        return {
          ...a,
          sharing: {
            ...a.sharing,
            contacts: a.sharing.contacts.map((c) => ({ ...c, link: `https://mp.example.com/a/${id}?k=test` })),
          },
        }
      }
    })
    await screen.findByTestId('artifact-frame')
    await userEvent.click(screen.getByRole('button', { name: /Share/ }))
    const dialog = await screen.findByTestId('share-dialog')
    expect(within(dialog).getByTestId('share-capabilities').textContent).toMatch(/Viewers can save data to it/)
    expect(within(dialog).getByRole('button', { name: /Copy personal link for/ })).toBeInTheDocument()
  })

  it('a page without capabilities has no chips, data or capability line', async () => {
    renderAt(`/a/${DASHBOARD}`)
    await screen.findByTestId('artifact-frame')
    expect(screen.queryByTestId('capability-chips')).not.toBeInTheDocument()
    expect(screen.queryByTestId('artifact-data')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Share/ }))
    const dialog = await screen.findByTestId('share-dialog')
    expect(within(dialog).queryByTestId('share-capabilities')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /Copy personal link/ })).not.toBeInTheDocument()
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
