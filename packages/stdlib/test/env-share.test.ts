import { describe, expect, it } from 'vitest'
import { CORE_TOOLS } from '../src/on-demand.ts'
import { employeePrompt } from '../src/prompt.ts'
import { DEFAULT_TOOLSET } from '../src/toolsets.ts'
import { desktopLink, harnessUrl, previewLink } from '../src/tools/env.ts'
import { stack } from './helpers.ts'

const BASE = 'https://harness.example.com'
const DOMAIN = 'preview.example.com'

describe('links the tools give the model', () => {
  it('are absolute with PUBLIC_URL, and paths without it', () => {
    expect(harnessUrl('/p/x', BASE)).toBe(`${BASE}/p/x`)
    expect(harnessUrl('/p/x', `${BASE}/`)).toBe(`${BASE}/p/x`)
    expect(harnessUrl('/p/x')).toBe('/p/x')
    expect(previewLink('ses_1', 8080, BASE)).toBe(`${BASE}/sessions/ses_1?tab=preview&port=8080`)
    expect(previewLink('ses_1', 8080)).toBe('/sessions/ses_1?tab=preview&port=8080')
    expect(desktopLink('ses_1', BASE)).toBe(`${BASE}/sessions/ses_1?tab=preview&desktop=1`)
  })

  it("the app's own preview address is url; the session's Preview tab, absolute, is dashboardUrl", async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    const up = await t.out('env.up', { image: 'node:22', expose: [8080], desktop: true })
    const real = `https://${up.envId.toLowerCase()}-8080.${DOMAIN}/`
    const dash = `${BASE}/sessions/${t.session.id}?tab=preview&port=8080`
    expect(up.previews).toEqual([{ port: 8080, url: real, dashboardUrl: dash }])
    expect(up.desktop.url).toBe(`${BASE}/sessions/${t.session.id}?tab=preview&desktop=1`)
    expect(await t.out('env.preview', {})).toMatchObject({ url: real, dashboardUrl: dash })
    const again = await t.out('env.up', { image: 'node:22', expose: [8080] })
    expect(again.previews).toEqual([{ port: 8080, url: real, dashboardUrl: dash }])
    const st = await t.out('env.status', {})
    expect(st.previews).toEqual([{ port: 8080, url: real, dashboardUrl: dash }])
    expect(st.desktop.url.startsWith(`${BASE}/`)).toBe(true)
  })

  it('without a preview address, url falls back to the absolute Preview tab', async () => {
    const t = await stack({ publicUrl: BASE })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    expect((await t.out('env.preview', {})).url).toBe(`${BASE}/sessions/${t.session.id}?tab=preview&port=8080`)
  })
})

describe('env.share', () => {
  it('by default gives the person who asked their own link (no sign-in), to send privately', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const s = await t.out('env.share', {})
    expect(s).toMatchObject({ port: 8080, audience: 'people', status: 'active' })
    expect(s.links).toEqual([{ contactId: t.ana.id, url: expect.stringMatching(/__mp_preview\/s\//) }])
    expect(s.url).toBe(s.links[0].url)
    expect(s.url.startsWith('https://')).toBe(true)
    expect(s.note).toMatch(/their own url/)
    expect(s.note).toMatch(/forwarded link/)
  })

  it('without a person who asked, shares with the session; the url is the real preview address', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    const other = await t.newSession('Scheduled')
    const run = await t.startRun(other.id)
    const ctx = t.ctxFor(other.id, run.id)
    const up = await t.out('env.up', { image: 'node:22', expose: [8080] }, ctx)
    const s = await t.out('env.share', {}, ctx)
    expect(s).toMatchObject({ audience: 'session', url: `https://${up.envId.toLowerCase()}-8080.${DOMAIN}/` })
    expect(s.note).toMatch(/exactly as it is/)
    const c = await t.out('env.share', { audience: 'company' }, ctx)
    expect(c.url).toBe(s.url)
  })

  /** A run caused by a Slack message in `channel` (`im` for a DM), as the router starts one. */
  const slackRun = async (t: Awaited<ReturnType<typeof stack>>, channel: string, channelType: string) => {
    const { event } = await t.events.ingest({
      source: 'integration:slack',
      type: channelType === 'im' ? 'message.direct' : 'message.mentioned',
      dedupeKey: `slack:test:${channel}`,
      subject: { system: 'slack', id: `${channel}/1712000002.000100` },
      payload: { channel, channel_type: channelType, user: 'U0TEST0001', text: 'show me the app' },
      actorContactId: t.ana.id,
    })
    const run = await t.sessions.createRun({
      sessionId: t.session.id,
      cause: { type: 'event', eventId: event.id, source: 'slack' },
      mode: 'ephemeral',
      requesterId: t.ana.id,
      input: [{ kind: 'user', content: { text: 'show me the app' } }],
    })
    await t.sessions.transition(run.id, 'queued', 'running')
    return t.ctxFor(t.session.id, run.id)
  }

  it('asked in a Slack channel, shares with its members and gives the plain url, not a personal link', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    const up = await t.out('env.up', { image: 'node:22', expose: [8080] })
    const ctx = await slackRun(t, 'C0TEST0001', 'channel')
    const s = await t.out('env.share', {}, ctx)
    expect(s).toMatchObject({ audience: 'slack_channel', slackChannel: 'C0TEST0001' })
    expect(s.url).toBe(`https://${up.envId.toLowerCase()}-8080.${DOMAIN}/`)
    expect(s.url).not.toMatch(/__mp_preview\/s\//)
    expect(s.note).toMatch(/members of that Slack channel/)
  })

  it('asked in a group DM, shares with its members too; asked in a DM, gives the person their own link', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const group = await t.out('env.share', {}, await slackRun(t, 'G0TEST0001', 'mpim'))
    expect(group).toMatchObject({ audience: 'slack_channel', slackChannel: 'G0TEST0001' })
    const dm = await t.out('env.share', {}, await slackRun(t, 'D0TEST0001', 'im'))
    expect(dm.audience).toBe('people')
    expect(dm.links).toEqual([{ contactId: t.ana.id, url: expect.stringMatching(/__mp_preview\/s\//) }])
  })

  it('slack_channel needs a channel: the one asked in, or one given; a DM id is refused', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const none = await t.call('env.share', { audience: 'slack_channel' })
    expect(none.isError).toBe(true)
    expect(JSON.stringify(none.output)).toMatch(/needs channel/)
    const given = await t.out('env.share', { audience: 'slack_channel', channel: 'C0TEST0002' })
    expect(given.slackChannel).toBe('C0TEST0002')
    expect((await t.call('env.share', { audience: 'slack_channel', channel: 'D0TEST0001' })).isError).toBe(true)
  })

  it('gives each listed person their own link, and passes the expiry on', async () => {
    const t = await stack({ publicUrl: BASE, previewDomain: DOMAIN })
    await t.out('env.up', { image: 'node:22', expose: [8080, 3000] })
    const bo = await t.directory.contacts.create({ name: 'Bo', email: 'bo@example.com' })
    const s = await t.out('env.share', { port: 3000, people: [t.ana.id, bo.id], expiresIn: '2 hours' })
    expect(s.audience).toBe('people')
    expect(s.links.map((l: { contactId: string }) => l.contactId)).toEqual([t.ana.id, bo.id])
    expect(new Set(s.links.map((l: { url: string }) => l.url)).size).toBe(2)
    // Several people: no single url to post, each gets theirs.
    expect(s.url).toBeUndefined()
  })

  it('refuses without an environment, an unexposed port, or an ambiguous one', async () => {
    const t = await stack()
    expect((await t.call('env.share', {})).isError).toBe(true)
    await t.out('env.up', { image: 'node:22', expose: [8080, 3000] })
    const which = await t.call('env.share', {})
    expect(which.isError).toBe(true)
    expect(which.output).toMatchObject({ ports: [8080, 3000] })
    expect((await t.call('env.share', { port: 22 })).isError).toBe(true)
    expect(t.shareList).toHaveLength(0)
  })

  it('refuses public shares where the deployment does not allow them; where it does they wait for approval', async () => {
    const off = await stack()
    await off.out('env.up', { image: 'node:22', expose: [8080] })
    const r = await off.call('env.share', { audience: 'public' })
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.output)).toMatch(/public shares are off/)
    expect(off.shareList).toHaveLength(0)

    const on = await stack({ publicShares: true })
    await on.out('env.up', { image: 'node:22', expose: [8080] })
    const p = await on.out('env.share', { audience: 'public' })
    expect(p.status).toBe('pending')
    expect(p.note).toMatch(/admin to approve/)
  })

  it('a retried call (same call id) shares once', async () => {
    const t = await stack()
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const ctx = t.ctx()
    const a = await t.tools.execute('env.share', {}, ctx)
    const b = await t.tools.execute('env.share', {}, ctx)
    expect(a.output).toEqual(b.output)
    expect(t.shareList).toHaveLength(1)
  })
})

describe('env.unshare and env.status', () => {
  it('revokes by id or by port, and env.status lists only live shares', async () => {
    const t = await stack({ publicUrl: BASE })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const a = await t.out('env.share', { audience: 'session' })
    await t.out('env.share', { audience: 'company' })
    expect((await t.out('env.status', {})).shares).toHaveLength(2)
    expect((await t.out('env.unshare', { shareId: a.shareId })).revoked).toBe(1)
    const st = await t.out('env.status', {})
    expect(st.shares).toHaveLength(1)
    expect(st.shares[0].audience).toBe('company')
    expect((await t.out('env.unshare', { port: 8080 })).revoked).toBe(1)
    expect((await t.out('env.status', {})).shares).toEqual([])
    expect((await t.call('env.unshare', {})).isError).toBe(true)
  })

  it('takes one person off a people share; the others keep their links', async () => {
    const t = await stack({ previewDomain: DOMAIN })
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const bo = await t.directory.contacts.create({ name: 'Bo', email: 'bo@example.com' })
    const s = await t.out('env.share', { people: [t.ana.id, bo.id] })
    const r = await t.out('env.unshare', { shareId: s.shareId, people: [bo.id] })
    expect(r.removed).toBe(1)
    expect(r.share.links.map((l: { contactId: string }) => l.contactId)).toEqual([t.ana.id])
  })

  it("can't revoke another session's share", async () => {
    const t = await stack()
    await t.out('env.up', { image: 'node:22', expose: [8080] })
    const a = await t.out('env.share', {})
    const other = await t.newSession('Other')
    const run = await t.startRun(other.id)
    const r = await t.tools.execute('env.unshare', { shareId: a.shareId }, t.ctxFor(other.id, run.id))
    expect(r.isError).toBe(true)
  })

  it('says when there is no environment', async () => {
    const t = await stack()
    expect((await t.out('env.status', {})).status).toBe('none')
  })
})

describe('the toolsets and the prompt', () => {
  it('offer env.share every day, and the prompt says to share and post the link as is', async () => {
    expect(CORE_TOOLS).toContain('env.share')
    for (const n of ['env.share', 'env.unshare', 'env.status']) expect(DEFAULT_TOOLSET).toContain(n)
    const t = await stack()
    const contact = await t.directory.contacts.require(t.employee.data.contactId)
    const prompt = employeePrompt({ employee: t.employee, contact, now: '2026-09-29T09:00:00.000Z' })
    expect(prompt).toMatch(/env\.share that port/)
    expect(prompt).toMatch(/never guess a host/)
  })

  it('without the shares service, env.share and env.unshare are not registered', async () => {
    const t = await stack({ previewShares: false })
    expect(t.names).not.toContain('env.share')
    expect(t.names).toContain('env.status')
  })
})
