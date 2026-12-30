import type { ApiEntry, Json } from '@mp/api'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Timeline } from '../src/components/history.tsx'
import {
  chatMessageFromCall,
  chatMessageFromEvent,
  harnessToolName,
  parseEventHeader,
  planChat,
} from '../src/lib/chat-messages.ts'
import { describeWork } from '../src/lib/history-steps.ts'

const HEAD = (type: string, subject: string) =>
  `[integration:slack ${type} slack:${subject}; from a person; Tue 2026-09-29 12:07 UTC]\n`

const event = (text: string, type = 'message.direct', trusted = true, source = 'integration:slack') => ({
  eventId: 'evt_1',
  source,
  type,
  text,
  trusted,
  expectedToAct: trusted,
})

let seq = 0
const entry = (kind: string, content: Json, meta: Record<string, Json> = {}): ApiEntry => ({
  id: `ent_${++seq}`,
  parent: null,
  kind,
  content,
  hash: String(seq),
  meta,
  createdAt: new Date(Date.UTC(2026, 8, 29, 12, seq)).toISOString(),
})
const call = (id: string, name: string, args: Record<string, Json>) =>
  entry('assistant', { text: null, toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
const result = (id: string, name: string, output: Json, isError = false) =>
  entry('tool_result', { toolCallId: id, name, output, ...(isError ? { isError } : {}) })

describe('event header', () => {
  it('splits the header from the body', () => {
    const h = parseEventHeader(`${HEAD('message.direct', 'D0TEST/1700000000.000100')}Slack DM Ana: hi`)
    expect(h).toMatchObject({
      source: 'integration:slack',
      type: 'message.direct',
      subject: { system: 'slack', id: 'D0TEST/1700000000.000100' },
      from: 'from a person',
      at: 'Tue 2026-09-29 12:07 UTC',
      body: 'Slack DM Ana: hi',
      truncated: false,
    })
    expect(parseEventHeader('no header here')).toBeNull()
  })

  it('notes a text cut for the model', () => {
    expect(
      parseEventHeader(`${HEAD('message.posted', 'C1/1.2')}Slack #a U1: x\n… (truncated, 12 more characters)`),
    ).toMatchObject({
      body: 'Slack #a U1: x',
      truncated: true,
    })
  })
})

describe('incoming Slack messages', () => {
  it('reads a DM: author, conversation, text', () => {
    const m = chatMessageFromEvent(
      event(`${HEAD('message.direct', 'D0TEST/1700000000.000100')}Slack DM Ana Novak (slack U0ANA): *hi* there`),
    )
    expect(m).toMatchObject({
      platform: 'slack',
      direction: 'in',
      kind: 'message',
      author: { name: 'Ana Novak', id: 'U0ANA' },
      channel: { id: 'D0TEST', label: 'DM', dm: true },
      threadKey: 'slack:D0TEST',
      inThread: false,
      ts: '1700000000.000100',
      text: '*hi* there',
      trusted: true,
    })
  })

  it('reads a reply in a channel thread, with its root quoted, files and a shared message', () => {
    const m = chatMessageFromEvent(
      event(
        `${HEAD('message.replied', 'C0TEST/1700000000.000100')}Slack #billing (message ts 1700000050.000200, reply in thread 1700000000.000100, started by @Bob (slack U0BOB): "is it (really) safe?") U0ANA: see this: [x] [file: log: 1.csv, slack file F0TEST1] [shared message from <@U0BOB> (https://example.slack.com/archives/C1/p1): "old news"]`,
        'message.replied',
      ),
    )
    expect(m).toMatchObject({
      author: { id: 'U0ANA' },
      channel: { id: 'C0TEST', label: '#billing', dm: false },
      threadKey: 'slack:C0TEST/1700000000.000100',
      inThread: true,
      ts: '1700000050.000200',
      text: 'see this: [x]',
      files: [{ name: 'log: 1.csv', id: 'F0TEST1' }],
      shared: [{ author: '<@U0BOB>', link: 'https://example.slack.com/archives/C1/p1', text: 'old news' }],
    })
  })

  it('reads edits and reactions', () => {
    expect(
      chatMessageFromEvent(
        event(`${HEAD('message.edited', 'C0TEST/1.1')}Slack #billing Ana (slack U0ANA) edited: fixed`, 'message.edited'),
      ),
    ).toMatchObject({ edited: true, text: 'fixed', author: { name: 'Ana' } })
    expect(
      chatMessageFromEvent(
        event(
          `${HEAD('reaction.added', 'D0TEST/1.5')}Slack DM Ana (slack U0ANA) reacted :tada: to message 1.5`,
          'reaction.added',
        ),
      ),
    ).toMatchObject({ kind: 'reaction', reaction: { emoji: 'tada', ts: '1.5' }, author: { name: 'Ana' } })
  })

  it('keeps an untrusted event marked', () => {
    const m = chatMessageFromEvent(
      event(`${HEAD('message.posted', 'C0TEST/1.1')}Slack #random U0CHEN: lunch anyone?`, 'message.posted', false),
    )
    expect(m).toMatchObject({ trusted: false, expectedToAct: false, author: { id: 'U0CHEN' } })
  })

  it('leaves what it cannot read as a plain event', () => {
    expect(chatMessageFromEvent(event('Slack DM Ana: no header'))).toBeNull()
    expect(
      chatMessageFromEvent(
        event(`${HEAD('message.deleted', 'C1/1.1')}Slack #a: a message by U1 was deleted (1.1)`, 'message.deleted'),
      ),
    ).toBeNull()
    expect(chatMessageFromEvent(event(`${HEAD('message.direct', 'D1/1.1')}Something else entirely`))).toBeNull()
    expect(chatMessageFromEvent(event('[mcp:linear task.assigned]\nPAY-1', 'task.assigned', true, 'mcp:linear'))).toBeNull()
  })

  it('reads Telegram messages as plain text', () => {
    const m = chatMessageFromEvent(
      event(
        '[integration:telegram message.direct telegram:1234/42; from a person; Tue 2026-09-29 12:07 UTC]\nTelegram DM (message 42) Ana Lima (@ana, telegram 1234): *hi* [photo: cat.jpg, telegram file AgAD1]',
        'message.direct',
        true,
        'integration:telegram',
      ),
    )
    expect(m).toMatchObject({
      platform: 'telegram',
      author: { name: 'Ana Lima', id: '1234' },
      channel: { label: 'DM', dm: true },
      threadKey: 'telegram:1234',
      format: 'plain',
      text: '*hi*',
      files: [{ name: 'cat.jpg', id: 'AgAD1' }],
    })
  })

  it('reads WhatsApp messages: a reply, its file, someone without a name', () => {
    const read = (body: string, type = 'message.direct') =>
      chatMessageFromEvent(
        event(
          `[integration:whatsapp ${type} whatsapp:381600000001/0a1b; from a person; Tue 2026-09-29 12:07 UTC]\n${body}`,
          type,
          true,
          'integration:whatsapp',
        ),
      )
    expect(
      read(
        'WhatsApp DM (message wamid.IN2, reply to message wamid.OUT1 by you: "noon (whatsapp time): ok?") Ana Lima (whatsapp 381600000001): this one [document: menu.pdf, whatsapp file 55]',
      ),
    ).toMatchObject({
      platform: 'whatsapp',
      author: { name: 'Ana Lima', id: '381600000001' },
      channel: { label: 'DM', dm: true },
      threadKey: 'whatsapp:381600000001',
      inThread: true,
      ts: 'wamid.IN2',
      text: 'this one',
      files: [{ name: 'menu.pdf', id: '55' }],
    })
    expect(read('WhatsApp DM (message wamid.IN3) someone (whatsapp RS.100): hi')!.author).toEqual({ id: 'RS.100' })
    expect(read('WhatsApp DM (message wamid.IN3) Ana (whatsapp RS.100) edited: hi', 'message.edited')).toMatchObject({
      edited: true,
    })
  })
})

describe('outgoing messages from tool calls', () => {
  const ok = (output: Json) => result('c1', 'x', output)
  const args = (a: Record<string, Json>) => JSON.stringify(a)

  it('reads a successful post, with its ts from the result (JSON text, as MCP returns it)', () => {
    const m = chatMessageFromCall(
      { name: 'mcp.slack.post_message', arguments: args({ channel: 'C0TEST', text: 'hi *all*' }) },
      ok('{"channel":"C0TEST","ts":"1.9"}'),
    )
    expect(m).toMatchObject({ direction: 'out', text: 'hi *all*', ts: '1.9', threadKey: 'slack:C0TEST/1.9', inThread: false })
  })

  it('reads a call made under its provider name (mcp__slack__post_message), as the model names it', () => {
    const m = chatMessageFromCall(
      { name: 'mcp__slack__post_message', arguments: args({ channel: 'D0TEST', text: 'Both. Run it twice.' }) },
      ok({ ts: '1.3' }),
    )
    expect(m).toMatchObject({ direction: 'out', text: 'Both. Run it twice.', channel: { label: 'DM', dm: true } })
    expect(harnessToolName('mcp__slack__post_message')).toBe('mcp.slack.post_message')
    expect(harnessToolName('git__read_file')).toBe('git.read_file')
    expect(harnessToolName('mcp__acme-crm__db__query')).toBe('mcp.acme-crm.db__query')
    expect(harnessToolName('mcp.slack.search')).toBe('mcp.slack.search')
    expect(describeWork([{ name: 'mcp__slack__search' }, { name: 'git__read_file' }])).toBe('searched Slack, read a file')
  })

  it('puts a reply in its thread, and a DM post in the DM', () => {
    expect(
      chatMessageFromCall(
        { name: 'mcp.slack.reply', arguments: args({ channel: 'C0TEST', thread_ts: '1.1', text: 'x' }) },
        ok({ ts: '1.2' }),
      ),
    ).toMatchObject({ threadKey: 'slack:C0TEST/1.1', inThread: true })
    expect(
      chatMessageFromCall(
        { name: 'mcp.slack.post_message', arguments: args({ channel: 'D0TEST', text: 'x' }) },
        ok({ ts: '1.2' }),
      ),
    ).toMatchObject({
      threadKey: 'slack:D0TEST',
      channel: { label: 'DM', dm: true },
    })
  })

  it('stays a tool call when it failed, is still running or is not a posting tool', () => {
    const post = { name: 'mcp.slack.post_message', arguments: args({ channel: 'C0TEST', text: 'x' }) }
    expect(chatMessageFromCall(post, result('c1', 'x', '{"error":"not_in_channel"}', true))).toBeNull()
    expect(chatMessageFromCall(post)).toBeNull()
    expect(chatMessageFromCall({ name: 'mcp.slack.read_thread', arguments: args({ channel: 'C0TEST' }) }, ok({}))).toBeNull()
    expect(chatMessageFromCall({ name: 'mcp.slack.post_message', arguments: 'not json' }, ok({}))).toBeNull()
  })

  it('reads uploads, edits and reactions', () => {
    expect(
      chatMessageFromCall(
        {
          name: 'mcp.slack.upload_file',
          arguments: args({ path: '/work/files/out/chart.png', channel: 'C0TEST', comment: 'chart' }),
        },
        ok({ fileId: 'F1', permalink: 'https://example.slack.com/files/F1' }),
      ),
    ).toMatchObject({
      text: 'chart',
      files: [{ name: 'chart.png', path: '/work/files/out/chart.png', id: 'F1' }],
      link: 'https://example.slack.com/files/F1',
    })
    expect(
      chatMessageFromCall(
        { name: 'mcp.slack.upload_file', arguments: args({ path: '/a.png', channel: 'C1' }) },
        ok({ permalink: 'javascript:alert(1)' }),
      ),
    ).not.toHaveProperty('link')
    expect(
      chatMessageFromCall(
        { name: 'mcp.slack.update_message', arguments: args({ channel: 'C0TEST', ts: '1.2', text: 'new' }) },
        ok({}),
      ),
    ).toMatchObject({ edited: true, ts: '1.2', text: 'new' })
    expect(
      chatMessageFromCall(
        { name: 'mcp.slack.react', arguments: args({ channel: 'C0TEST', ts: '1.2', name: ':eyes:' }) },
        ok({ ok: true }),
      ),
    ).toMatchObject({
      kind: 'reaction',
      reaction: { emoji: 'eyes', ts: '1.2' },
    })
  })

  it('reads Telegram sends', () => {
    expect(
      chatMessageFromCall(
        { name: 'mcp.telegram.send_message', arguments: args({ chat_id: -100, text: '**hi**' }) },
        ok({ chat_id: -100, message_id: 7, subject: 'telegram:-100/5' }),
      ),
    ).toMatchObject({ platform: 'telegram', format: 'markdown', ts: '7', threadKey: 'telegram:-100/5', channel: { dm: false } })
  })

  it('reads WhatsApp sends', () => {
    expect(
      chatMessageFromCall(
        { name: 'mcp.whatsapp.reply', arguments: args({ chat_id: '381600000001', message_id: 'wamid.IN1', text: 'noon' }) },
        ok({ chat_id: '381600000001', message_id: 'wamid.OUT1', subject: 'whatsapp:381600000001/0a1b' }),
      ),
    ).toMatchObject({
      platform: 'whatsapp',
      ts: 'wamid.OUT1',
      inThread: true,
      threadKey: 'whatsapp:381600000001',
      channel: { dm: true },
    })
  })
})

describe('the conversation across a history', () => {
  const dm = entry(
    'event',
    event(`${HEAD('message.direct', 'D0TEST/1.1')}Slack DM Ana Novak (slack U0ANA): can you check INV-7?`),
  )
  const react = call('c1', 'mcp.slack.react', { channel: 'D0TEST', ts: '1.1', name: 'eyes' })
  const reactOk = result('c1', 'mcp.slack.react', '{"ok":true}')
  const lookup = call('c2', 'billing.get_invoice', { id: 'INV-7' })
  const lookupOk = result('c2', 'billing.get_invoice', { id: 'INV-7' })
  const answer = call('c3', 'mcp.slack.post_message', { channel: 'D0TEST', text: 'Done: INV-7 is paid, <@U0ANA>.' })
  const answerOk = result('c3', 'mcp.slack.post_message', '{"channel":"D0TEST","ts":"1.3"}')
  const channel = entry(
    'event',
    event(`${HEAD('message.mentioned', 'C0TEST/2.1')}Slack #billing U0BOB: and INV-8?`, 'message.mentioned'),
  )
  const failed = call('c4', 'mcp.slack.reply', { channel: 'C0TEST', thread_ts: '2.1', text: 'Looking.' })
  const failedRes = result('c4', 'mcp.slack.reply', '{"error":"not_in_channel"}', true)
  const thanks = entry(
    'event',
    event(
      `${HEAD('reaction.added', 'D0TEST/1.3')}Slack DM Ana Novak (slack U0ANA) reacted :+1: to message 1.3`,
      'reaction.added',
    ),
  )
  const history = [dm, react, reactOk, lookup, lookupOk, answer, answerOk, channel, failed, failedRes, thanks]
  const items = history
    .filter((e) => e.kind !== 'tool_result')
    .map((e) => ({
      entry: e,
      results: new Map(
        history.filter((r) => r.kind === 'tool_result').map((r) => [(r.content as { toolCallId: string }).toolCallId, r]),
      ),
    }))

  it('groups a thread, keeps the order, and puts reactions on their messages', () => {
    const plan = planChat(items)
    expect([...plan.messages.keys()]).toEqual([dm.id, 'c1', 'c3', channel.id, thanks.id])
    expect(plan.continues).toEqual(new Set(['c1', 'c3']))
    expect(plan.reactions.get('slack:D0TEST/1.1')).toEqual([{ emoji: 'eyes', by: 'you', direction: 'out' }])
    expect(plan.reactions.get('slack:D0TEST/1.3')).toEqual([{ emoji: '+1', by: 'Ana Novak', direction: 'in' }])
    expect(plan.names.get('slack:U0ANA')).toBe('Ana Novak')
    expect(plan.channels.get('C0TEST')).toBe('#billing')
  })

  it('shows messages as chat, other entries as they were, and a failed post as a tool call with its error', () => {
    render(<Timeline entries={history} chatContext={{ employee: { id: 'emp_1', name: 'Billing Bot' } }} technical />)
    const msgs = screen.getAllByTestId('chat-message')
    expect(msgs.map((m) => m.dataset.direction)).toEqual(['in', 'out', 'in'])
    expect(within(msgs[0]!).getByText('Ana Novak')).toBeTruthy()
    expect(within(msgs[1]!).getByText('Billing Bot')).toBeTruthy()
    // The mention reads as the name seen in the history.
    expect(within(msgs[1]!).getByTestId('mrkdwn-mention').textContent).toBe('@Ana Novak')
    // Reactions: the employee's 👀 on Ana's message, Ana's 👍 on the answer.
    expect(within(msgs[0]!).getByTestId('chat-reactions').textContent).toContain('👀')
    expect(within(msgs[1]!).getByTestId('chat-reactions').textContent).toContain('👍')
    const calls = screen.getAllByTestId('tool-call').map((t) => t.textContent)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('billing.get_invoice')
    expect(calls[1]).toContain('mcp.slack.reply')
    expect(calls[1]).toContain('error')
    // The raw header isn't shown by default.
    expect(screen.queryByText(/integration:slack message.direct/)).toBeNull()
  })

  it('shows the raw event and the tool call behind their toggles', () => {
    render(<Timeline entries={history} technical />)
    const [incoming, outgoing] = screen.getAllByTestId('chat-message')
    fireEvent.click(within(incoming!).getByRole('button', { name: 'Details' }))
    expect(within(incoming!).getByTestId('chat-raw').textContent).toContain('[integration:slack message.direct slack:D0TEST/1.1')
    expect(screen.getAllByTestId('tool-call')).toHaveLength(2)
    fireEvent.click(within(outgoing!).getByRole('button', { name: 'Tool call' }))
    expect(within(outgoing!).getByTestId('tool-call').textContent).toContain('mcp.slack.post_message')
    expect(screen.getAllByTestId('tool-call')).toHaveLength(3)
  })

  it('marks an untrusted message and links to Slack when the workspace is known', () => {
    const e = entry(
      'event',
      event(`${HEAD('message.posted', 'C0TEST/3.1')}Slack #random U0CHEN: lunch anyone?`, 'message.posted', false),
    )
    render(<Timeline entries={[e]} chatContext={{ slackTeamId: 'T0TEST' }} />)
    expect(screen.getByTestId('chat-untrusted')).toBeTruthy()
    expect(screen.getByText('context only')).toBeTruthy()
    expect(screen.getByTestId('chat-open').getAttribute('href')).toBe(
      'https://app.slack.com/client/T0TEST/C0TEST/thread/C0TEST-3.1',
    )
  })

  it('previews an uploaded image from the employee files, and uses the contact picture and name', () => {
    const up = call('c9', 'mcp.slack.upload_file', { path: '/report/chart.png', channel: 'C0TEST', comment: 'chart' })
    const upOk = result('c9', 'mcp.slack.upload_file', { fileId: 'F9' })
    render(
      <Timeline
        entries={[channel, up, upOk]}
        chatContext={{
          people: new Map([['slack:U0BOB', { contactId: 'con_bob', name: 'Bob Smith' }]]),
          fileUrl: (p) => `/files${p}`,
        }}
      />,
    )
    expect(screen.getByText('Bob Smith')).toBeTruthy()
    expect(screen.getByTestId('chat-file-preview').getAttribute('src')).toBe('/files/report/chart.png')
    expect(screen.getByTestId('chat-file').textContent).toBe('chart.png')
  })
})
