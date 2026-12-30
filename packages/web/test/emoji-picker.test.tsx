import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { Composer } from '../src/components/chat-composer.tsx'
import { EMOJI_GROUPS, searchEmoji } from '../src/lib/emoji-data.ts'
import { CHN, CON, createMockApi, createMockDb, createMockLive } from '../src/mock/index.ts'

beforeEach(() => localStorage.clear())

function setup() {
  const db = createMockDb({ now: Date.now() })
  const api = createMockApi(db, { me: { id: CON.ana, name: 'Ana Novak', access: 'admin' } })
  return { api, data: { api, live: createMockLive(db.now), mock: true } }
}

describe('emoji data', () => {
  it('has every group, and finds emoji by name and by other words', () => {
    expect(EMOJI_GROUPS.length).toBe(9)
    expect(EMOJI_GROUPS.flatMap((g) => g.emojis).length).toBeGreaterThan(1800)
    expect(searchEmoji('thumbs up')[0]!.emoji).toBe('👍')
    expect(searchEmoji(':party')[0]!.emoji).toBe('🥳')
    expect(searchEmoji('christmas tree')[0]!.emoji).toBe('🎄')
    expect(searchEmoji('lol').map((e) => e.emoji)).toContain('🤣')
    expect(searchEmoji('zzzzqq')).toEqual([])
    expect(searchEmoji('  ')).toEqual([])
  })
})

describe('the emoji picker', () => {
  it('puts the emoji where the caret is and gives the box back its focus', async () => {
    const user = userEvent.setup()
    const { data } = setup()
    const onSend = vi.fn(async () => {})
    const { DataProvider } = await import('../src/lib/api.tsx')
    render(
      <DataProvider value={data}>
        <Composer placeholder="Message" onSend={onSend} />
      </DataProvider>,
    )
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    await user.type(box, 'lunch now')
    box.setSelectionRange(5, 5)
    fireEvent.select(box)
    await user.click(screen.getByRole('button', { name: 'Add an emoji' }))
    const picker = await screen.findByTestId('emoji-picker')
    await within(picker).findByRole('region', { name: 'Food & Drink' })
    await user.type(within(picker).getByLabelText('Search emoji'), 'pizza{Enter}')
    await waitFor(() => expect(box).toHaveValue('lunch🍕 now'))
    await waitFor(() => expect(box).toHaveFocus())
    expect(box.selectionStart).toBe('lunch🍕'.length)
    // Enter in the picker picked; it didn't send.
    expect(onSend).not.toHaveBeenCalled()
    await user.keyboard('!{Enter}')
    expect(onSend).toHaveBeenCalledWith('lunch🍕! now', [])

    await user.click(screen.getByRole('button', { name: 'Add an emoji' }))
    const recent = await screen.findByRole('region', { name: 'Recent' })
    expect(
      within(recent)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['🍕'])
    await user.keyboard('{ArrowDown}')
    expect(within(recent).getByRole('button')).toHaveFocus()
  })

  it('offers every emoji as a reaction behind More', async () => {
    const user = userEvent.setup()
    const { api, data } = setup()
    render(
      <MemoryRouter initialEntries={[`/chat/${CHN.billing}`]}>
        <App data={data} />
      </MemoryRouter>,
    )
    await user.click((await screen.findAllByRole('button', { name: 'Add a reaction' }))[0]!)
    expect(within(await screen.findByTestId('reaction-picker')).getByRole('button', { name: 'React 👍' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More emoji' }))
    const react = vi.spyOn(api, 'addReaction')
    await user.type(await screen.findByLabelText('Search emoji'), 'taco')
    await user.click(await screen.findByRole('button', { name: 'taco' }))
    await waitFor(() => expect(react).toHaveBeenCalledWith(expect.any(String), '🌮'))
  })
})
