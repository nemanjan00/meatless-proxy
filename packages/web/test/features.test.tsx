import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { ASSISTANT_OPEN_KEY } from '../src/lib/assistant.tsx'
import { CON, createMockDataLayer, EMP } from '../src/mock/index.ts'

async function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  await screen.findByTestId('badge-inbox')
  return data
}

beforeEach(() => {
  localStorage.clear()
})

describe('Settings → Features', () => {
  it('lists the flags, and turning the assistant off hides it at once (⌘J too)', async () => {
    await renderAt('/settings/features')
    const list = await screen.findByTestId('feature-settings')
    expect(within(list).getAllByTestId('feature-row')).toHaveLength(7)
    expect(screen.getAllByTestId('assistant-toggle').length).toBeGreaterThan(0)
    fireEvent.click(within(list).getByRole('switch', { name: 'Dashboard assistant on' }))
    await waitFor(() => expect(screen.queryByTestId('assistant-toggle')).toBeNull())
    act(() => {
      fireEvent.keyDown(window, { key: 'j', ctrlKey: true })
    })
    expect(screen.queryByTestId('assistant-panel')).toBeNull()
    // Back to the default: it comes back.
    fireEvent.click(await within(list).findByRole('button', { name: 'Reset' }))
    await screen.findAllByTestId('assistant-toggle')
  })

  it('a remembered open sidebar stays closed while the assistant is off', async () => {
    localStorage.setItem(ASSISTANT_OPEN_KEY, '1')
    const data = createMockDataLayer({ now: Date.now() })
    await data.api.setFeature('assistant', false)
    render(
      <MemoryRouter initialEntries={['/now']}>
        <App data={data} />
      </MemoryRouter>,
    )
    await screen.findByTestId('badge-inbox')
    await waitFor(() => expect(screen.queryByTestId('assistant-panel')).toBeNull())
    expect(screen.queryByTestId('assistant-toggle')).toBeNull()
  })

  it('the housekeeping section says when dreaming or its auto-apply is turned off', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    data.api.me = async () => ({ contactId: CON.ana, name: 'Ana Novak', access: 'admin', via: 'session' })
    const real = data.api.housekeeping.bind(data.api)
    data.api.housekeeping = async (id) => {
      const o = await real(id)
      return {
        ...o,
        schedules: { ...o.schedules, dreaming: { ...o.schedules.dreaming, enabled: false, nextAt: null, featureOff: true } },
        dreamingApply: { ...o.dreamingApply, mode: 'none', featureOff: true },
      }
    }
    render(
      <MemoryRouter initialEntries={[`/employees/${EMP.infra}`]}>
        <App data={data} />
      </MemoryRouter>,
    )
    const section = await screen.findByTestId('housekeeping', undefined, { timeout: 5000 })
    expect(await within(section).findByTestId('housekeeping-feature-off', undefined, { timeout: 5000 })).toHaveTextContent(
      'Turned off in Settings → Features',
    )
    expect(within(section).getByTestId('housekeeping-apply-off')).toHaveTextContent('Dreaming only proposes')
    expect(within(section).getByRole('button', { name: /Dreaming now/ })).toBeDisabled()
    expect(within(section).getByRole('button', { name: /Review now/ })).toBeEnabled()
  }, 20_000)
})
