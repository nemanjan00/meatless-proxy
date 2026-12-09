import type { ApiEntry, Json, Message, MessageData } from '@mp/api'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Timeline } from '../src/components/history.tsx'
import { chatMessageFromCall, chatMessageFromEvent, chatThreadIds, planChat } from '../src/lib/chat-messages.ts'

const head = (type: string, subject: string, from = 'from a person', source = 'chat') =>
  `[${source} ${type} ${subject}; ${from}; Tue 2026-09-29 12:07 UTC]\n`

const event = (text: string, type = 'message.posted', trusted = true, source = 'chat') => ({
  eventId: 'evt_1',
  source,
  type,
  text,
  trusted,
  expectedToAct: trusted,
})

let seq = 0
const entry = (kind: string, content: Json): ApiEntry => ({
  id: `ent_${++seq}`,
  parent: null,
  kind,
  content,
  hash: String(seq),
  meta: {},
  createdAt: new Date(Date.UTC(2026, 8, 29, 12, seq)).toISOString(),
})
const call = (id: string, name: string, args: Record<string, Json>) =>
  entry('assistant', { text: null, toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
const result = (id: string, name: string, output: Json, isError = false) =>
  entry('tool_result', { toolCallId: id, name, output, ...(isError ? { isError } : {}) })
const ok = (output: Json) => result('c1', 'x', output)
const args = (a: Record<string, Json>) => JSON.stringify(a)

const record = (id: string, data: Partial<MessageData>): Message => ({
  kind: 'message',
  id,
  version: 1,
  key: null,
  data: {
    channelId: 'chn_billing',
    threadId: null,
    author: { type: 'person', id: 'con_ana', name: 'Ana Novak' },
    text: '',
    tags: [],
    mentions: [],
    ...data,
  } as MessageData,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
})

describe('incoming harness chat', () => {
  it('reads a top-level message: channel, thread, Markdown text and attachment lines', () => {
    const m = chatMessageFromEvent(
      event(
        `${head('message.posted', 'thread msg_1')}#billing: is the **run** on track?\nsecond line\n[image: chart.png 800x600, attachment att_1: "A bar chart"]\n[file: notes.txt 1.2 KB text/plain, attachment att_2]`,
      ),
    )
    expect(m).toMatchObject({
      platform: 'chat',
      direction: 'in',
      author: { kind: 'person' },
      channel: { label: '#billing', dm: false },
      threadKey: 'chat:msg_1',
      inThread: false,
      ts: 'msg_1',
      text: 'is the **run** on track?\nsecond line',
      format: 'markdown',
      files: [
        { name: 'chart.png', attachmentId: 'att_1', image: true },
        { name: 'notes.txt', attachmentId: 'att_2', image: false },
      ],
      chat: { threadId: 'msg_1', channelName: 'billing' },
    })
  })

  it('reads replies, DMs, edits, a local agent and a cut text', () => {
    expect(
      chatMessageFromEvent(event(`${head('message.replied', 'thread msg_1')}#dm-0a1b2c: thanks`, 'message.replied')),
    ).toMatchObject({
      inThread: true,
      channel: { label: 'DM', dm: true },
      threadKey: 'chat:msg_1',
    })
    expect(
      chatMessageFromEvent(event(`${head('message.edited', 'thread msg_1')}message.edited: fixed`, 'message.edited')),
    ).toMatchObject({
      edited: true,
      text: 'fixed',
    })
    expect(
      chatMessageFromEvent(
        event(
          `${head('message.replied', 'thread msg_1', "from another AI agent (Bo's agent, on behalf of Bo)")}#billing: hi`,
          'message.replied',
        ),
      ),
    ).toMatchObject({ author: { kind: 'person', name: "Bo's agent", agentFor: 'Bo' } })
    expect(
      chatMessageFromEvent(
        event(`${head('message.posted', 'thread msg_2')}#billing: long… [120 more characters: chat.read for the rest]`),
      ),
    ).toMatchObject({ text: 'long…', truncated: true })
  })

  it('reads a message another session forwarded', () => {
    const m = chatMessageFromEvent(
      event(
        `${head('session.message', 'thread ses_1', 'from another AI session', 'session')}Forwarded by @foxy#router, your router. Act on it here and answer people where they wrote; don't report back to the router, it needs no reply:\nAna asked: **lunch** anyone?`,
        'session.message',
        true,
        'session',
      ),
    )
    expect(m).toMatchObject({
      platform: 'session',
      relay: { from: '@foxy#router', forwarded: true },
      author: { name: '@foxy#router', kind: 'session' },
      text: 'Ana asked: **lunch** anyone?',
    })
    expect(
      chatMessageFromEvent(
        event(
          `${head('session.message', 'thread ses_1', 'from another AI session', 'session')}Message from @bo#pay-1 (reply with sessions.message to @bo#pay-1):\nDone.`,
          'session.message',
          true,
          'session',
        ),
      ),
    ).toMatchObject({ relay: { from: '@bo#pay-1', forwarded: false }, text: 'Done.' })
  })

  it('leaves what it cannot read as a plain event', () => {
    expect(
      chatMessageFromEvent(event(`${head('reaction.added', 'thread msg_1')}reaction.added: hi`, 'reaction.added')),
    ).toBeNull()
    expect(chatMessageFromEvent(event('#billing: no header'))).toBeNull()
    expect(chatMessageFromEvent(event(`${head('message.posted', 'chat:x')}#billing: no thread`))).toBeNull()
    expect(
      chatMessageFromEvent(
        event(`${head('session.message', 'thread ses_1', '', 'session')}Something else`, 'session.message', true, 'session'),
      ),
    ).toBeNull()
  })
})

describe('outgoing harness chat', () => {
  it('reads posts, replies and invites with their attachments', () => {
    expect(
      chatMessageFromCall(
        { name: 'chat.post', arguments: args({ channel: '#billing', text: 'hi', attachments: [{ path: '/out/a.png' }] }) },
        ok({ channel: 'billing', messageId: 'msg_9', threadId: 'msg_9' }),
      ),
    ).toMatchObject({
      platform: 'chat',
      direction: 'out',
      channel: { label: '#billing' },
      threadKey: 'chat:msg_9',
      ts: 'msg_9',
      inThread: false,
      files: [{ name: 'a.png', path: '/out/a.png' }],
    })
    expect(
      chatMessageFromCall(
        { name: 'chat.reply', arguments: args({ threadId: 'msg_2', text: 'ok' }) },
        ok({ messageId: 'msg_3', threadId: 'msg_1' }),
      ),
    ).toMatchObject({ threadKey: 'chat:msg_1', inThread: true, ts: 'msg_3' })
    expect(
      chatMessageFromCall(
        { name: 'chat.invite', arguments: args({ threadId: 'msg_1', who: ['ana'], text: 'can you approve?' }) },
        ok({ messageId: 'msg_4', threadId: 'msg_1', invited: ['@ana'] }),
      ),
    ).toMatchObject({ text: '@ana can you approve?' })
  })

  it('reads edits and reactions, and stays a tool call when it failed, repeated or is running', () => {
    expect(
      chatMessageFromCall({ name: 'chat.edit', arguments: args({ messageId: 'msg_3', text: 'new' }) }, ok({})),
    ).toMatchObject({
      edited: true,
      ts: 'msg_3',
    })
    expect(
      chatMessageFromCall({ name: 'chat.react', arguments: args({ messageId: 'msg_1', emoji: '👀' }) }, ok({})),
    ).toMatchObject({
      kind: 'reaction',
      reaction: { emoji: '👀', ts: 'msg_1' },
    })
    const post = { name: 'chat.post', arguments: args({ channel: 'finance', text: 'x' }) }
    expect(chatMessageFromCall(post, result('c1', 'chat.post', { error: 'no such channel' }, true))).toBeNull()
    expect(chatMessageFromCall(post, ok({ duplicate: true, messageId: 'msg_1', threadId: 'msg_1' }))).toBeNull()
    expect(chatMessageFromCall(post)).toBeNull()
    expect(chatMessageFromCall({ name: 'chat.read', arguments: args({ channel: 'billing' }) }, ok({}))).toBeNull()
  })

  it("reads the dashboard assistant's question to an employee, with the answer", () => {
    expect(
      chatMessageFromCall(
        { name: 'assistant.ask_employee', arguments: args({ employee: 'billing-bot', question: 'Is INV-7 paid?' }) },
        ok({
          status: 'answered',
          employee: { id: 'emp_1', name: 'Billing Bot', handle: 'billing-bot' },
          question: 'Is INV-7 paid?',
          channelId: 'chn_dm',
          threadId: 'msg_5',
          path: '/chat/chn_dm/msg_5',
          answer: 'Yes, on Sep 3.',
        }),
      ),
    ).toMatchObject({
      direction: 'out',
      text: 'Is INV-7 paid?',
      link: '/chat/chn_dm/msg_5',
      ask: { employee: { id: 'emp_1', name: 'Billing Bot' }, answer: 'Yes, on Sep 3.' },
    })
  })
})

describe('a harness chat conversation in the history', () => {
  const question = entry(
    'event',
    event(
      `${head('message.posted', 'thread msg_1')}#billing: is the **run** on track?\n[image: run.png 800x600, attachment att_1]`,
    ),
  )
  const react = call('c1', 'chat.react', { messageId: 'msg_1', emoji: '👀' })
  const reactOk = result('c1', 'chat.react', { messageId: 'msg_1' })
  const reply = call('c2', 'chat.reply', { threadId: 'msg_1', text: 'Yes: **all** sent.' })
  const replyOk = result('c2', 'chat.reply', { messageId: 'msg_2', threadId: 'msg_1' })
  const agent = entry(
    'event',
    event(
      `${head('message.replied', 'thread msg_1', "from another AI agent (Eli's agent, on behalf of Eli)")}#billing: thanks`,
      'message.replied',
    ),
  )
  const failed = call('c3', 'chat.post', { channel: 'finance', text: 'x' })
  const failedRes = result('c3', 'chat.post', { error: 'no such channel: #finance' }, true)
  const history = [question, react, reactOk, reply, replyOk, agent, failed, failedRes]
  const threads = new Map([
    [
      'msg_1',
      [
        record('msg_1', {
          author: { type: 'person', id: 'con_eli', name: 'Eli Brown' },
          text: 'is the **run** on track?',
          attachments: [{ id: 'att_1', kind: 'image', name: 'run.png', mime: 'image/png', size: 10 }],
          reactions: { '👀': [{ kind: 'session', id: 'ses_1' }], '🙏': [{ kind: 'contact', id: 'con_eli' }] },
        }),
        record('msg_2', {
          threadId: 'msg_1',
          author: { type: 'session', id: 'ses_1', name: '@billing-bot#run' },
          text: 'Yes: **all** sent.',
          reactions: { '✅': [{ kind: 'contact', id: 'con_eli' }] },
        }),
        record('msg_3', {
          threadId: 'msg_1',
          author: { type: 'person', id: 'con_eli', name: "Eli's agent", agentFor: 'Eli Brown' },
          text: 'thanks',
        }),
      ],
    ],
  ])
  const channels = new Map([['chn_billing', { name: 'billing', dm: false }]])

  it('finds the threads it is about', () => {
    expect(chatThreadIds(history)).toEqual(['msg_1'])
  })

  it('matches messages to their records: authors, attachments, reactions, the channel', () => {
    const items = history
      .filter((e) => e.kind !== 'tool_result')
      .map((e) => ({
        entry: e,
        results: new Map(
          history.filter((r) => r.kind === 'tool_result').map((r) => [(r.content as { toolCallId: string }).toolCallId, r]),
        ),
      }))
    const plan = planChat(items, { threads, channels })
    const q = plan.messages.get(question.id)!
    expect(q.author).toMatchObject({ name: 'Eli Brown', id: 'con_eli', kind: 'person' })
    expect(q.chat?.attachments?.[0]?.id).toBe('att_1')
    expect(q.chat?.reactions?.map((r) => r.emoji)).toEqual(['👀', '🙏'])
    expect(q.chat?.channelId).toBe('chn_billing')
    expect(plan.messages.get(agent.id)!.author).toMatchObject({ name: "Eli's agent", agentFor: 'Eli Brown' })
    expect(plan.continues).toEqual(new Set(['c1', 'c2', agent.id]))
  })

  it('shows them as chat with Markdown, attachments, reactions and an Open in Chat link', () => {
    const { container } = render(
      <Timeline
        entries={history}
        chatContext={{
          employee: { id: 'emp_1', name: 'Billing Bot' },
          attachmentUrl: (id) => `/api/chat/attachments/${id}`,
          chat: { threads, channels },
        }}
        technical
      />,
    )
    const msgs = screen.getAllByTestId('chat-message')
    expect(msgs.map((m) => m.dataset.direction)).toEqual(['in', 'out', 'in'])
    expect(within(msgs[0]!).getByText('Eli Brown')).toBeTruthy()
    expect(within(msgs[0]!).getByText('run').tagName).toBe('STRONG')
    expect(within(msgs[0]!).getByTestId('chat-file-preview').getAttribute('src')).toBe('/api/chat/attachments/att_1')
    expect(within(msgs[0]!).getByTestId('chat-reactions').textContent).toContain('🙏')
    expect(within(msgs[0]!).getByTestId('chat-open').getAttribute('href')).toBe('/chat/chn_billing/msg_1')
    expect(within(msgs[1]!).getByText('Billing Bot')).toBeTruthy()
    expect(within(msgs[1]!).getByTestId('chat-reactions').textContent).toContain('✅')
    expect(within(msgs[2]!).getByText('agent of Eli Brown')).toBeTruthy()
    // The failed post stays a tool call with its error; the raw call is behind the toggle.
    const calls = screen.getAllByTestId('tool-call')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.textContent).toContain('error')
    fireEvent.click(within(msgs[1]!).getByRole('button', { name: 'Tool call' }))
    expect(within(msgs[1]!).getByTestId('tool-call').textContent).toContain('chat.reply')
    fireEvent.click(within(msgs[0]!).getByRole('button', { name: 'Details' }))
    expect(within(msgs[0]!).getByTestId('chat-raw').textContent).toContain('[chat message.posted thread msg_1')
    expect(container.querySelector('script')).toBeNull()
  })

  it('without the records: the text, attachments by id, and someone as the author', () => {
    render(<Timeline entries={[question]} chatContext={{ attachmentUrl: (id) => `/a/${id}` }} />)
    expect(screen.getByText('Someone')).toBeTruthy()
    expect(screen.getByTestId('chat-file-preview').getAttribute('src')).toBe('/a/att_1')
    expect(screen.queryByTestId('chat-open')).toBeNull()
  })

  it('shows a forwarded message and an assistant question with its answer', () => {
    const fwd = entry(
      'event',
      event(
        `${head('session.message', 'thread ses_2', 'from another AI session', 'session')}Forwarded by @foxy#router, your router. Act on it here and answer people where they wrote; don't report back to the router, it needs no reply:\nplease check INV-7`,
        'session.message',
        true,
        'session',
      ),
    )
    const ask = call('a1', 'assistant.ask_employee', { employee: 'billing-bot', question: 'Is INV-7 paid?' })
    const askOk = result('a1', 'assistant.ask_employee', {
      status: 'answered',
      employee: { id: 'emp_1', name: 'Billing Bot', handle: 'billing-bot' },
      question: 'Is INV-7 paid?',
      channelId: 'chn_dm',
      threadId: 'msg_5',
      path: '/chat/chn_dm/msg_5',
      answer: 'Yes, on **Sep 3**.',
    })
    render(<Timeline entries={[fwd, ask, askOk]} chatContext={{ employee: { id: 'assistant', name: 'Assistant' } }} />)
    expect(screen.getByTestId('chat-relay').textContent).toBe('Forwarded by')
    expect(screen.getByText('@foxy')).toBeTruthy()
    expect(screen.getByText('Asked Billing Bot for you ·')).toBeTruthy()
    expect(screen.getByTestId('chat-answer').textContent).toContain('Yes, on Sep 3.')
    const links = screen.getAllByTestId('chat-open').map((a) => a.getAttribute('href'))
    expect(links).toContain('/chat/chn_dm/msg_5')
  })
})
