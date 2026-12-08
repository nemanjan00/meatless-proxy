import { ManualClock } from '@mp/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSlackIntegration } from '../src/index.ts'
import { SEARCH_CACHE_MS, SEARCH_CONCURRENCY } from '../src/tools.ts'
import { type FakeSlack, startFakeSlack, TOKEN } from './fake-slack.ts'

let slack: FakeSlack
let client: Client
let closeServer: () => Promise<void>
let clock: ManualClock

// An hour after the fake workspace's newest message (1712000003).
const NOW = (1712000003 + 3600) * 1000

beforeEach(async () => {
  slack = await startFakeSlack()
  const c1 = slack.channels.get('C1')!
  c1.messages.push(
    { ts: '1712000002.700100', user: 'U2', text: '<@U9> can you check the Deploy logs?', thread_ts: '1712000002.000100' },
    // Three days before NOW.
    { ts: String(1712000003 + 3600 - 3 * 86400) + '.000100', user: 'U2', text: 'an old deploy note for <@U9>' },
  )
  c1.messages.find((m) => m.ts === '1712000002.000100')!.reply_count = 2
  slack.channels.set('C3', {
    id: 'C3',
    name: 'alerts',
    is_member: true,
    messages: [{ ts: '1712000003.500100', user: 'U1', text: 'deploy failed, <@U9|ana> please look' }],
  })
  const integration = createSlackIntegration({
    secrets: { botToken: TOKEN, signingSecret: 'shh-test' },
    baseUrl: slack.url,
    sleep: async () => {},
    clock: (clock = new ManualClock(NOW)),
  })
  const server = integration.createMcpServer()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientSide)
  closeServer = () => server.close()
})
afterEach(async () => {
  await client.close()
  await closeServer()
  await slack.close()
})

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean }
const search = async (args: Record<string, unknown>) => {
  const r = (await client.callTool({ name: 'search', arguments: args })) as ToolResult
  const text = r.content[0]?.text ?? ''
  let value: Record<string, unknown> = { text }
  try {
    value = JSON.parse(text)
  } catch {}
  return { isError: r.isError === true, value }
}
const tsOf = (v: Record<string, unknown>) => (v.messages as { ts: string }[]).map((m) => m.ts)

describe('search', () => {
  it("finds who is tagged across the app's channels, thread replies included, newest first", async () => {
    const r = await search({ mentions: 'U9' })
    expect(r.isError).toBe(false)
    expect(r.value.messages).toEqual([
      {
        channel: 'C3',
        channel_name: 'alerts',
        ts: '1712000003.500100',
        user: 'U1',
        text: 'deploy failed, <@U9|ana> please look',
      },
      {
        channel: 'C1',
        channel_name: 'general',
        ts: '1712000002.700100',
        user: 'U2',
        text: '<@U9> can you check the Deploy logs?',
        thread_ts: '1712000002.000100',
      },
    ])
    // Only the channels the app is in (C2 isn't one), and the message older than the window isn't there.
    expect(r.value).toMatchObject({ total: 2, channels_searched: 3 })
    expect(r.value).not.toHaveProperty('truncated')
    expect(slack.callsTo('conversations.history').map((c) => c.params.channel)).not.toContain('C2')
  })

  it('matches every word in any case, a quoted phrase as one, and the author', async () => {
    expect(tsOf((await search({ query: 'DEPLOY logs' })).value)).toEqual(['1712000002.700100'])
    expect(tsOf((await search({ query: '"deploy failed"' })).value)).toEqual(['1712000003.500100'])
    expect(tsOf((await search({ query: 'deploy', from: 'U1' })).value)).toEqual(['1712000003.500100', '1712000002.000100'])
    expect(tsOf((await search({ query: 'deploy', channels: ['C1'] })).value)).toEqual(['1712000002.700100', '1712000002.000100'])
  })

  it('reads further back with since_hours, up to a week', async () => {
    expect(tsOf((await search({ query: 'old deploy' })).value)).toEqual([])
    expect(tsOf((await search({ query: 'old deploy', since_hours: 96 })).value)).toHaveLength(1)
    expect((await search({ query: 'old deploy', since_hours: 24 * 8 })).isError).toBe(true)
  })

  it('needs something to look for, and a real user id', async () => {
    expect((await search({})).isError).toBe(true)
    expect((await search({ mentions: '@ana' })).isError).toBe(true)
  })

  it("a channel it can't read is reported and the rest still searched", async () => {
    const r = await search({ query: 'deploy', channels: ['C2', 'C3'] })
    expect(r.value).toMatchObject({ skipped: [{ channel: 'C2', error: 'not_in_channel' }] })
    expect(tsOf(r.value)).toEqual(['1712000003.500100'])
  })

  it('stops after its call budget and says so', async () => {
    for (let i = 0; i < 210; i++) slack.channels.set(`CX${i}`, { id: `CX${i}`, name: `x${i}`, is_member: true, messages: [] })
    const r = await search({ query: 'deploy' })
    expect(r.value.truncated).toBe(true)
    expect(slack.calls.length).toBeLessThanOrEqual(200 + 5)
  })

  it('finds replies in the window to a thread started before it, and skips threads quiet since then', async () => {
    const at = (hoursAgo: number) => `${(NOW / 1000 - hoursAgo * 3600).toFixed(0)}.000100`
    const c3 = slack.channels.get('C3')!
    c3.messages.push(
      // Started three days ago, answered half an hour ago.
      { ts: at(72), user: 'U1', text: 'weekly sync notes', reply_count: 1, latest_reply: at(0.5) },
      { ts: at(0.5), user: 'U2', text: 'the sync moved to Thursday', thread_ts: at(72) },
      // Started and last answered four days ago.
      { ts: at(96), user: 'U1', text: 'old sync thread', reply_count: 1, latest_reply: at(95) },
      { ts: at(95), user: 'U2', text: 'sync done', thread_ts: at(96) },
    )
    const r = await search({ query: 'sync', channels: ['C3'] })
    expect(r.value.messages).toEqual([
      { channel: 'C3', ts: at(0.5), user: 'U2', text: 'the sync moved to Thursday', thread_ts: at(72) },
    ])
    // Only the thread with a reply in the window was opened.
    expect(slack.callsTo('conversations.replies').map((c) => c.params.ts)).toEqual([at(72)])
  })

  it('reads channels and threads in parallel, a few calls at a time, with the same results as one by one', async () => {
    for (let i = 0; i < 10; i++)
      slack.channels.set(`CP${i}`, {
        id: `CP${i}`,
        name: `p${i}`,
        is_member: true,
        messages: [{ ts: `1712000003.${String(i).padStart(6, '0')}`, user: 'U1', text: `deploy ${i}` }],
      })
    slack.delay('conversations.history', 30)
    const r = await search({ query: 'deploy' })
    const peak = slack.peakInFlight('conversations.history')
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(SEARCH_CONCURRENCY)
    // Newest first across channels, and every channel read once.
    expect(tsOf(r.value)).toEqual([
      '1712000003.500100',
      ...Array.from({ length: 10 }, (_, i) => `1712000003.${String(9 - i).padStart(6, '0')}`),
      '1712000002.700100',
      '1712000002.000100',
    ])
    expect(r.value).toMatchObject({ channels_searched: 13 })
    expect(slack.callsTo('conversations.history')).toHaveLength(13)
  })

  it('reuses what a search read for the next one, topped up with what was posted since, until it expires', async () => {
    const first = await search({ query: 'deploy' })
    const histories = slack.callsTo('conversations.history').length
    const replies = slack.callsTo('conversations.replies').length
    expect(replies).toBeGreaterThan(0)
    // Another search right after: the same results, no thread read again, one short history call per channel.
    const again = await search({ query: 'deploy' })
    expect(again.value).toEqual(first.value)
    expect(slack.callsTo('conversations.replies')).toHaveLength(replies)
    const topUps = slack.callsTo('conversations.history').slice(histories)
    expect(topUps).toHaveLength(histories)
    // Each from the newest message it had (a channel with none in the window from the window's start).
    const firstOldest = Number(slack.callsTo('conversations.history')[0]!.params.oldest)
    expect(topUps.map((c) => Number(c.params.oldest) > firstOldest).sort()).toEqual([false, true, true])
    // A message posted since is found.
    clock.advance(10_000)
    slack.channels.get('C3')!.messages.push({ ts: '1712003610.000100', user: 'U2', text: 'deploy fixed' })
    expect(tsOf((await search({ query: 'deploy' })).value)[0]).toBe('1712003610.000100')
    // Once expired, channels are read whole again.
    clock.advance(SEARCH_CACHE_MS)
    const before = slack.callsTo('conversations.history').length
    await search({ query: 'deploy' })
    expect(
      slack
        .callsTo('conversations.history')
        .slice(before)
        .every((c) => Number(c.params.oldest) < 1712000000),
    ).toBe(true)
    expect(slack.callsTo('conversations.replies').length).toBeGreaterThan(replies)
  })

  it('reads channels and threads again for a wider window than what it read', async () => {
    await search({ query: 'deploy' })
    const replies = slack.callsTo('conversations.replies').length
    const before = slack.callsTo('conversations.history').length
    expect(tsOf((await search({ query: 'old deploy', since_hours: 96 })).value)).toHaveLength(1)
    const reads = slack.callsTo('conversations.history').slice(before)
    expect(reads).toHaveLength(3)
    expect(reads.every((c) => Number(c.params.oldest) < 1712000003 - 96 * 3600)).toBe(true)
    expect(slack.callsTo('conversations.replies').length).toBeGreaterThan(replies)
    // The narrower window afterwards is served by the wider read.
    expect(tsOf((await search({ query: 'deploy' })).value)).toEqual([
      '1712000003.500100',
      '1712000002.700100',
      '1712000002.000100',
    ])
  })
})
