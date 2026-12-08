import type { Message } from '@mp/api'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { type MessageActions, MessageItem } from '../src/components/chat-message.tsx'
import { satisfactionText } from '../src/components/feedback.tsx'
import { TooltipProvider } from '../src/components/ui/tooltip.tsx'

const message = (author: Message['data']['author']): Message =>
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
      author,
      text: 'The refund is done.',
      tags: [],
      createdAt: '2026-01-01T10:00:00Z',
    },
  }) as unknown as Message

const actions = (feedback?: MessageActions['feedback']): MessageActions => ({
  react: () => {},
  edit: async () => {},
  remove: () => {},
  ...(feedback ? { feedback } : {}),
})

const employee = { type: 'session' as const, id: 'ses_1', name: 'Billing Bot#refund' }

describe("feedback on an employee's message", () => {
  it('👍, 👎 with what was wrong, and save as note', async () => {
    const feedback = vi.fn(async () => {})
    render(
      <TooltipProvider>
        <MessageItem m={message(employee)} actions={actions(feedback)} />
      </TooltipProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Helpful' }))
    expect(feedback).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'msg_1' }), 'positive')
    fireEvent.click(screen.getByRole('button', { name: 'Save as note' }))
    expect(feedback).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'msg_1' }), 'note')
    fireEvent.click(screen.getByRole('button', { name: 'Not helpful' }))
    fireEvent.change(await screen.findByLabelText('What should change'), { target: { value: 'Use reports instead' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(feedback).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'msg_1' }), 'negative', 'Use reports instead'),
    )
  })

  it('a failed 👎 keeps what was typed', async () => {
    const feedback = vi.fn(async () => {
      throw new Error('offline')
    })
    render(
      <TooltipProvider>
        <MessageItem m={message(employee)} actions={actions(feedback)} />
      </TooltipProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Not helpful' }))
    fireEvent.change(await screen.findByLabelText('What should change'), { target: { value: 'Wrong date' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(feedback).toHaveBeenCalled())
    expect(screen.getByLabelText('What should change')).toHaveValue('Wrong date')
  })

  it("a person's message, or no feedback action, has none", () => {
    const { unmount } = render(
      <TooltipProvider>
        <MessageItem m={message({ type: 'person', id: 'con_b', name: 'Bo Example' })} actions={actions(async () => {})} />
      </TooltipProvider>,
    )
    expect(screen.queryByRole('button', { name: 'Helpful' })).toBeNull()
    unmount()
    render(
      <TooltipProvider>
        <MessageItem m={message(employee)} actions={actions()} />
      </TooltipProvider>,
    )
    expect(screen.queryByRole('button', { name: 'Helpful' })).toBeNull()
  })

  it('satisfaction reads as a share', () => {
    expect(satisfactionText(0.834)).toBe('83%')
    expect(satisfactionText(null)).toBe('–')
  })
})
