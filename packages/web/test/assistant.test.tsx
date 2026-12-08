import { type NowItem, appPageFor, assistantStarters, docAnchor } from '@mp/api'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { ASSISTANT_OPEN_KEY, highlightTarget, selectionFromUrl } from '../src/lib/assistant.tsx'
import { createMockDataLayer, EMP } from '../src/mock/index.ts'
import { docHref } from '../src/pages/docs.tsx'
import { mineAssistant } from '../src/pages/now.tsx'

let where = ''
function Where() {
  where = useLocation().pathname
  return null
}

async function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
      <Where />
    </MemoryRouter>,
  )
  await screen.findByTestId('badge-inbox')
  return data
}

const panel = () => screen.queryByTestId('assistant-panel')

async function openPanel() {
  fireEvent.click((await screen.findAllByTestId('assistant-toggle'))[0]!)
  return screen.findByTestId('assistant-panel')
}

async function ask(text: string) {
  const p = panel()!
  const box = within(p).getByRole('textbox', { name: 'Message' })
  fireEvent.change(box, { target: { value: text } })
  fireEvent.keyDown(box, { key: 'Enter' })
}

beforeEach(() => {
  localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('assistant sidebar', () => {
  it('opens from the page header and with ⌘J / Ctrl+J, and remembers it per viewer', async () => {
    await renderAt('/now')
    expect(panel()).toBeNull()
    await openPanel()
    expect(localStorage.getItem(ASSISTANT_OPEN_KEY)).toBe('1')
    act(() => {
      fireEvent.keyDown(window, { key: 'j', ctrlKey: true })
    })
    await waitFor(() => expect(panel()).toBeNull())
    expect(localStorage.getItem(ASSISTANT_OPEN_KEY)).toBe('0')
    act(() => {
      fireEvent.keyDown(window, { key: 'J', metaKey: true })
    })
    expect(await screen.findByTestId('assistant-panel')).toBeInTheDocument()
  })

  it('starts open when the viewer left it open, and closed when storage fails', async () => {
    localStorage.setItem(ASSISTANT_OPEN_KEY, '1')
    await renderAt('/now')
    expect(await screen.findByTestId('assistant-panel')).toBeInTheDocument()
  })

  it('survives a browser that refuses storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    await renderAt('/now')
    expect(panel()).toBeNull()
    await openPanel()
    expect(panel()).toBeInTheDocument()
  })

  it('suggests starters for the page you are on', async () => {
    await renderAt('/usage')
    const p = await openPanel()
    const starters = await within(p).findByTestId('assistant-starters')
    expect(within(starters).getByText('What did we spend this week?')).toBeInTheDocument()
  })

  it('sends your message with the page context and streams the reply', async () => {
    const data = await renderAt(`/employees/${EMP.billing}`)
    const send = vi.spyOn(data.api, 'assistantSend')
    await openPanel()
    await ask('what is this?')
    await waitFor(() => expect(send).toHaveBeenCalled())
    expect(send.mock.calls[0]![0]).toMatchObject({
      text: 'what is this?',
      page: { path: `/employees/${EMP.billing}`, selection: { employee: EMP.billing } },
    })
    const p = panel()!
    await waitFor(() => expect(within(p).getByText('what is this?')).toBeInTheDocument())
    expect(await within(p).findByText(/This is the mock assistant/, {}, { timeout: 8000 })).toBeInTheDocument()
    await waitFor(() => expect(within(p).queryByTestId('assistant-working')).toBeNull())
  })

  it('follows the assistant to a page and points at the field', async () => {
    await renderAt('/now')
    await openPanel()
    await ask('take me to notifications')
    await waitFor(() => expect(where).toBe('/settings/notifications'))
    const field = await screen.findByText('Desktop notifications')
    const target = field.closest('[data-assistant-target="notifications-desktop"]')!
    expect(target).not.toBeNull()
    await waitFor(() => expect(target).toHaveAttribute('data-assistant-highlight'))
    // The panel stays open across the navigation.
    expect(await within(panel()!).findByTestId('assistant-navigate')).toHaveTextContent('/settings/notifications')
  })

  it('applies a change only when you confirm it', async () => {
    const data = await renderAt('/now')
    const confirm = vi.spyOn(data.api, 'confirmAssistantChange')
    await openPanel()
    await ask('turn on desktop notifications')
    const card = await within(panel()!).findByTestId('assistant-change', {}, { timeout: 8000 })
    expect(card).toHaveAttribute('data-status', 'pending')
    expect(within(card).getByText('PUT /api/me/notifications')).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
    fireEvent.click(within(card).getByRole('button', { name: /Confirm/ }))
    await waitFor(() => expect(within(panel()!).getByTestId('assistant-change')).toHaveAttribute('data-status', 'applied'))
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('shows the whole request on the card, query included', async () => {
    await renderAt('/now')
    await openPanel()
    await ask('forget the wiki secret')
    const card = await within(panel()!).findByTestId('assistant-change', {}, { timeout: 8000 })
    expect(within(card).getByTestId('assistant-change-request')).toHaveTextContent(
      'DELETE /api/secrets?name=WIKI_TOKEN&scopeType=global',
    )
  })

  it('shows a question it asked an employee for you, with the thread and the reply', async () => {
    await renderAt('/now')
    await openPanel()
    await ask('ask support did the refund go out?')
    const card = await within(panel()!).findByTestId('assistant-ask', {}, { timeout: 8000 })
    expect(card).toHaveTextContent('Asked Support Bot for you')
    expect(card).toHaveTextContent('did the refund go out?')
    expect(within(card).getByRole('link', { name: 'Open thread' })).toHaveAttribute('href', expect.stringMatching(/^\/chat\//))
    const reply = await within(panel()!).findByTestId('assistant-employee-reply')
    expect(reply).toHaveTextContent('Support Bot')
    expect(reply).toHaveTextContent('the refund went out this morning')
  })

  it('starts a new conversation', async () => {
    await renderAt('/now')
    await openPanel()
    await ask('hello')
    await waitFor(() => expect(within(panel()!).getByText('hello')).toBeInTheDocument())
    fireEvent.click(within(panel()!).getByRole('button', { name: 'New conversation' }))
    expect(await within(panel()!).findByTestId('assistant-starters')).toBeInTheDocument()
    await waitFor(() => expect(within(panel()!).queryByText('hello')).toBeNull())
  })
})

describe('docs page', () => {
  it('renders a document with anchors the assistant links to', async () => {
    await renderAt('/docs/spec')
    const h = await screen.findByRole('heading', { name: 'The dashboard assistant' })
    expect(h).toHaveAttribute('id', 'the-dashboard-assistant')
    expect(await screen.findByRole('link', { name: 'Setting up vegan' })).toBeInTheDocument()
  })

  it('says so for a document that does not exist', async () => {
    await renderAt('/docs/nope')
    expect(await screen.findByText('No such document.')).toBeInTheDocument()
  })
})

describe('assistant helpers', () => {
  it("keeps your own assistant runs in Now whichever employee is selected, and nobody else's", () => {
    const item = (employee: { id: string; name: string; assistant?: true }, assistantFor?: string) =>
      ({ employee, session: { data: { meta: assistantFor ? { assistantFor } : {} } } }) as unknown as NowItem
    const assistant = { id: 'emp_assistant', name: 'Assistant', assistant: true as const }
    expect(mineAssistant(item(assistant, 'con_me'), 'con_me')).toBe(true)
    expect(mineAssistant(item(assistant, 'con_other'), 'con_me')).toBe(false)
    expect(mineAssistant(item({ id: EMP.billing, name: 'Billing Bot' }, 'con_me'), 'con_me')).toBe(false)
    expect(mineAssistant(item(assistant, 'con_me'), undefined)).toBe(false)
  })

  it('reads the records a URL is about', () => {
    expect(selectionFromUrl('/employees/emp_01X')).toEqual({ employee: 'emp_01X' })
    expect(selectionFromUrl('/chat/chn_01A/msg_01B')).toEqual({ channel: 'chn_01A', thread: 'msg_01B' })
    expect(selectionFromUrl('/records/trigger/trg_01T')).toEqual({ trigger: 'trg_01T' })
    expect(selectionFromUrl('/triggers', '?trigger=trg_01T&x=1')).toEqual({ trigger: 'trg_01T' })
    expect(selectionFromUrl('/settings/limits')).toEqual({})
    expect(selectionFromUrl('/employees/not an id')).toEqual({})
  })

  it('maps paths to pages and starters', () => {
    expect(appPageFor('/employees/emp_01X')?.title).toBe('Employee')
    expect(appPageFor('/settings/limits?x=1')?.title).toBe('Settings › Limits')
    expect(appPageFor('/docs/spec#harness-chat')?.title).toBe('Docs')
    expect(appPageFor('/nowhere')).toBeUndefined()
    expect(assistantStarters('/usage', false)[0]).toBe('What did we spend this week?')
    expect(assistantStarters('/nowhere', true).length).toBeGreaterThan(0)
  })

  it('links between docs on the Docs page, and anchors like GitHub', () => {
    expect(docHref('execution.md#runs')).toBe('/docs/execution#runs')
    expect(docHref('../docs/setup.md')).toBe('/docs/setup')
    expect(docHref('#tagging')).toBe('#tagging')
    expect(docHref('https://example.com')).toBe('https://example.com')
    expect(docHref('javascript:alert(1)')).toBe('')
    expect(docAnchor('Harness chat')).toBe('harness-chat')
    expect(docAnchor('`api_request` & friends')).toBe('api_request--friends')
  })

  it('waits for a target to render, then highlights it for a moment', async () => {
    vi.useFakeTimers()
    try {
      const stop = highlightTarget('late-target', { holdMs: 1000 })
      const el = document.createElement('div')
      el.setAttribute('data-assistant-target', 'late-target')
      vi.advanceTimersByTime(200)
      expect(el).not.toHaveAttribute('data-assistant-highlight')
      document.body.append(el)
      vi.advanceTimersByTime(100)
      expect(el).toHaveAttribute('data-assistant-highlight')
      vi.advanceTimersByTime(1000)
      expect(el).not.toHaveAttribute('data-assistant-highlight')
      stop()
      el.remove()
    } finally {
      vi.useRealTimers()
    }
  })
})
