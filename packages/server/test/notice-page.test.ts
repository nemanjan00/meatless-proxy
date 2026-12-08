import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  NOTICE_STYLE,
  NOTICE_STYLE_SRC,
  noticeCsp,
  noticePage,
  safeHref,
  sentence,
  statusNotice,
  wantsPage,
} from '../src/http/notice-page.ts'
import { startingPage } from '../src/apps/front.ts'

describe('the notice page', () => {
  it('escapes every text it is given', () => {
    const html = noticePage({
      title: '<script>alert(1)</script>',
      body: ['Ask "Ana" & <b>Bo</b>', "it's fine"],
      footnote: '<img src=x onerror=alert(1)>',
      actions: [{ label: '<i>Sign in</i>', href: '/login?next=/a&b="c"' }],
    })
    expect(html).not.toContain('<script>alert(1)')
    expect(html).toContain('<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>')
    expect(html).toContain('Ask &quot;Ana&quot; &amp; &lt;b&gt;Bo&lt;/b&gt;')
    expect(html).toContain('it&#39;s fine')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;i&gt;Sign in&lt;/i&gt;')
    expect(html).toContain('href="/login?next=/a&amp;b=&quot;c&quot;"')
  })

  it('drops links that are not paths or http(s)', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref(' JavaScript:alert(1)')).toBeNull()
    expect(safeHref('data:text/html,hi')).toBeNull()
    expect(safeHref('//evil.example.com/')).toBeNull()
    expect(safeHref('')).toBeNull()
    expect(safeHref('/login?next=%2F')).toBe('/login?next=%2F')
    expect(safeHref('https://vegan.example.com/apps')).toBe('https://vegan.example.com/apps')
    const html = noticePage({
      title: 'x',
      actions: [
        { label: 'Bad', href: 'javascript:alert(1)' },
        { label: 'Good', href: '/' },
      ],
    })
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('>Bad<')
    // The first action that survives is the primary one when none says so.
    expect(html).toContain('<a class="btn primary" href="/">Good</a>')
  })

  it('marks the primary action and keeps the others secondary', () => {
    const html = noticePage({
      title: 'Private',
      actions: [
        { label: 'Sign in with Slack', href: '/auth/slack/start' },
        { label: 'Sign in with Google', href: '/auth/oidc/start', primary: true },
      ],
    })
    expect(html).toContain('<a class="btn" href="/auth/slack/start">Sign in with Slack</a>')
    expect(html).toContain('<a class="btn primary" href="/auth/oidc/start">Sign in with Google</a>')
    expect(noticePage({ title: 'No actions' })).not.toContain('class="actions"')
  })

  it('shows the tone it is given, info by default and for anything unknown', () => {
    expect(noticePage({ title: 'x', tone: 'error' })).toContain('class="mark t-error"')
    expect(noticePage({ title: 'x', tone: 'progress' })).toContain('class="mark t-progress"')
    expect(noticePage({ title: 'x' })).toContain('class="mark t-info"')
    expect(noticePage({ title: 'x', tone: 'nope' as 'info' })).toContain('class="mark t-info"')
  })

  it('makes no requests: styles inline, the leaf inline, nothing loaded', () => {
    const html = noticePage({ title: 'x', body: 'y' })
    expect(html).not.toMatch(/<link|<img|src=|@import|url\(/)
    expect(html).toContain('<svg viewBox="0 0 32 32"')
    expect(html).toContain('prefers-color-scheme:dark')
    expect(html).toContain('name="viewport"')
  })

  it("allows its stylesheet by hash, and a script only by the page's nonce", () => {
    const hash = `'sha256-${createHash('sha256').update(NOTICE_STYLE).digest('base64')}'`
    expect(NOTICE_STYLE_SRC).toBe(hash)
    expect(noticePage({ title: 'x' })).toContain(`<style>${NOTICE_STYLE}</style>`)
    const csp = noticeCsp()
    expect(csp).toContain(`style-src ${hash}`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('script-src')
    const withScript = noticeCsp({ scriptNonce: 'abc', frameAncestors: "'self'" })
    expect(withScript).toContain("script-src 'nonce-abc'")
    expect(withScript).toContain("connect-src 'self'")
    expect(withScript).toContain("frame-ancestors 'self'")
    expect(noticePage({ title: 'x', script: { nonce: 'abc', code: 'void 0' } })).toContain('<script nonce="abc">void 0</script>')
  })

  it('turns a status and a line of text into a titled sentence, naming vegan instead of "the harness"', () => {
    expect(sentence('this link expired: ask for a new one')).toBe('This link expired: ask for a new one.')
    expect(sentence('Done!')).toBe('Done!')
    const gone = statusNotice(410, 'this share has ended')
    expect(gone).toContain('<h1>This link has ended</h1>')
    expect(gone).toContain('<p>This share has ended.</p>')
    expect(statusNotice(401, 'open this preview from the harness UI')).toContain('<p>Open this preview from vegan.</p>')
    expect(statusNotice(403, 'no')).toContain('t-warning')
    expect(statusNotice(500, 'internal error')).toContain('t-error')
    expect(statusNotice(404, 'x', { title: 'Own title' })).toContain('<h1>Own title</h1>')
  })

  it('is for page loads only: scripts, frames and API calls keep a line of text', () => {
    expect(wantsPage({ 'sec-fetch-dest': 'document' })).toBe(true)
    expect(wantsPage({ 'sec-fetch-dest': 'iframe', accept: 'text/html' })).toBe(false)
    expect(wantsPage({ 'sec-fetch-dest': 'empty' })).toBe(false)
    expect(wantsPage({ accept: 'text/html,application/xhtml+xml' })).toBe(true)
    expect(wantsPage({ accept: '*/*' })).toBe(false)
    expect(wantsPage({})).toBe(false)
    expect(wantsPage({ 'sec-fetch-dest': 'document' }, 'POST')).toBe(false)
  })

  it("the apps' Starting page is a notice that polls under its nonce", () => {
    const html = startingPage('lunch-<poll>', 'n0nce')
    expect(html).toContain('<h1>Starting lunch-&lt;poll&gt;…</h1>')
    expect(html).toContain('class="mark t-progress"')
    expect(html).toContain('<p id="s">')
    expect(html).toContain('<script nonce="n0nce">')
    expect(html).not.toContain('lunch-<poll>')
  })
})
