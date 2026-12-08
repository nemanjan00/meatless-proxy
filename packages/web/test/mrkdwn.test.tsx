import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { emojiLabel } from '../src/lib/emoji.ts'
import { Mrkdwn, mrkdwnToText, parseInline, parseMrkdwn, safeUrl } from '../src/lib/mrkdwn.tsx'

describe('mrkdwn: inline formatting', () => {
  it('reads bold, italic, strike and code', () => {
    expect(parseInline('*a* _b_ ~c~ `d`')).toEqual([
      { t: 'bold', children: [{ t: 'text', text: 'a' }] },
      { t: 'text', text: ' ' },
      { t: 'italic', children: [{ t: 'text', text: 'b' }] },
      { t: 'text', text: ' ' },
      { t: 'strike', children: [{ t: 'text', text: 'c' }] },
      { t: 'text', text: ' ' },
      { t: 'code', text: 'd' },
    ])
  })

  it('nests formatting', () => {
    expect(parseInline('*bold _and italic_*')).toEqual([
      {
        t: 'bold',
        children: [
          { t: 'text', text: 'bold ' },
          { t: 'italic', children: [{ t: 'text', text: 'and italic' }] },
        ],
      },
    ])
  })

  it('leaves markers inside words and unclosed ones as text', () => {
    expect(parseInline('snake_case_name 2*3*4 a * b *open')).toEqual([{ t: 'text', text: 'snake_case_name 2*3*4 a * b *open' }])
  })

  it('keeps code literal: no formatting or links inside', () => {
    expect(parseInline('`*x* <@U1> :eyes:`')).toEqual([{ t: 'code', text: '*x* <@U1> :eyes:' }])
  })

  it('reads the Markdown a model writes: **bold**, ~~strike~~ and [label](url)', () => {
    expect(parseInline('**big** ~~gone~~ [docs](https://example.com/a)')).toEqual([
      { t: 'bold', children: [{ t: 'text', text: 'big' }] },
      { t: 'text', text: ' ' },
      { t: 'strike', children: [{ t: 'text', text: 'gone' }] },
      { t: 'text', text: ' ' },
      { t: 'link', url: 'https://example.com/a', children: [{ t: 'text', text: 'docs' }] },
    ])
  })

  it('reads links, mentions, channels and broadcasts in angle brackets', () => {
    expect(parseInline('<https://example.com/x?a=1&amp;b=2|the *page*> <@U0ANA> <@U0BOB|bo> <#C0TEST|billing> <!here>')).toEqual([
      {
        t: 'link',
        url: 'https://example.com/x?a=1&b=2',
        children: [
          { t: 'text', text: 'the ' },
          { t: 'bold', children: [{ t: 'text', text: 'page' }] },
        ],
      },
      { t: 'text', text: ' ' },
      { t: 'user', id: 'U0ANA' },
      { t: 'text', text: ' ' },
      { t: 'user', id: 'U0BOB', name: 'bo' },
      { t: 'text', text: ' ' },
      { t: 'channel', id: 'C0TEST', name: 'billing' },
      { t: 'text', text: ' ' },
      { t: 'broadcast', name: 'here' },
    ])
  })

  it('reads the names the harness filled in (`@Ana (slack U1)`) as mentions', () => {
    expect(parseInline('ask @Ana Novak (slack U0ANA) please')).toEqual([
      { t: 'text', text: 'ask ' },
      { t: 'user', id: 'U0ANA', name: 'Ana Novak' },
      { t: 'text', text: ' please' },
    ])
  })

  it('turns known shortcodes into emoji and leaves the rest, and times, alone', () => {
    expect(parseInline(':eyes: :not-an-emoji: 10:30:00')).toEqual([
      { t: 'emoji', name: 'eyes', char: '👀' },
      { t: 'text', text: ' :not-an-emoji: 10:30:00' },
    ])
    expect(emojiLabel('white_check_mark')).toBe('✅')
    expect(emojiLabel(':wave::skin-tone-3:')).toBe('👋')
    expect(emojiLabel('👍')).toBe('👍')
    expect(emojiLabel('partyparrot')).toBe(':partyparrot:')
  })

  it('links bare URLs without the sentence punctuation after them', () => {
    expect(parseInline('see https://example.com/a_b_c.')).toEqual([
      { t: 'text', text: 'see ' },
      { t: 'link', url: 'https://example.com/a_b_c', children: [{ t: 'text', text: 'https://example.com/a_b_c' }] },
      { t: 'text', text: '.' },
    ])
  })

  it('decodes Slack escapes in text', () => {
    expect(parseInline('a &lt;b&gt; &amp;amp;')).toEqual([{ t: 'text', text: 'a <b> &amp;' }])
  })
})

describe('mrkdwn: blocks', () => {
  it('reads code blocks, quotes and lists', () => {
    const blocks = parseMrkdwn('intro\n```\nline *1*\n<@U1>\n```\n> quoted *bit*\n> more\n• one\n• two\n1. first\n2) second')
    expect(blocks.map((b) => b.t)).toEqual(['p', 'pre', 'quote', 'list', 'list'])
    expect(blocks[1]).toEqual({ t: 'pre', text: 'line *1*\n<@U1>' })
    expect(blocks[3]).toMatchObject({ t: 'list', ordered: false, items: [[{ text: 'one' }], [{ text: 'two' }]] })
    expect(blocks[4]).toMatchObject({ t: 'list', ordered: true })
  })

  it('quotes the rest of the message after >>>', () => {
    const blocks = parseMrkdwn('hi\n>>> all of\nthis')
    expect(blocks[1]).toMatchObject({ t: 'quote', children: [{ t: 'p' }] })
  })

  it('does not read *bold* at a line start as a bullet', () => {
    expect(parseMrkdwn('*Status:* green')[0]).toMatchObject({ t: 'p', children: [{ t: 'bold' }, { t: 'text' }] })
  })

  it('plain text (Telegram) keeps its markers and only links URLs', () => {
    expect(parseMrkdwn('*not bold* > no quote https://example.com', { plain: true })).toEqual([
      {
        t: 'p',
        children: [
          { t: 'text', text: '*not bold* > no quote ' },
          { t: 'link', url: 'https://example.com/', children: [{ t: 'text', text: 'https://example.com' }] },
        ],
      },
    ])
  })

  it('reads as one line of plain text for previews', () => {
    expect(
      mrkdwnToText('*Hi* <@U1> in <#C1>, see <https://x.example|this> :tada:\n• a', {
        user: () => 'Ana',
        channel: () => '#billing',
      }),
    ).toBe('Hi @Ana in #billing, see this 🎉 a')
  })
})

describe('mrkdwn: safety', () => {
  it('only follows http(s) and mailto links', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(safeUrl('vbscript:x')).toBeNull()
    expect(safeUrl('mailto:ana@example.com')).toBe('mailto:ana@example.com')
    expect(parseInline('<javascript:alert(1)|click me>')).toEqual([{ t: 'text', text: '<javascript:alert(1)|click me>' }])
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ t: 'text', text: '[x](javascript:alert(1))' }])
  })

  it('renders HTML in a message as text, never as elements', () => {
    const { container } = render(
      <Mrkdwn
        text={
          '<script>alert(1)</script> <img src=x onerror=alert(1)> &lt;b onmouseover=alert(1)&gt;hi&lt;/b&gt; <javascript:alert(1)|click> [y](javascript:alert(2)) *<iframe src=https://evil.example>*'
        }
      />,
    )
    expect(container.querySelector('script, img, iframe, b')).toBeNull()
    for (const a of container.querySelectorAll('a')) expect(a.getAttribute('href')).toMatch(/^https:/)
    expect(container.textContent).toContain('<script>alert(1)</script>')
    expect(container.textContent).toContain('<b onmouseover=alert(1)>hi</b>')
    expect(container.textContent).toContain('<javascript:alert(1)|click>')
  })

  it('opens links in a new tab without the opener or a referrer', () => {
    render(<Mrkdwn text="<https://example.com/a|docs>" />)
    const a = screen.getByRole('link', { name: 'docs' })
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toContain('noopener')
    expect(a.getAttribute('rel')).toContain('noreferrer')
  })

  it('shows mentions by the names the page knows, else the id', () => {
    render(
      <Mrkdwn
        text="<@U0ANA> <@U0ZED> <#C0TEST>"
        names={{ user: (id) => (id === 'U0ANA' ? 'Ana' : undefined), channel: () => '#billing' }}
      />,
    )
    expect(screen.getByText('@Ana')).toBeTruthy()
    expect(screen.getByText('@U0ZED')).toBeTruthy()
    expect(screen.getByText('#billing')).toBeTruthy()
  })

  it('survives deep nesting and long input', () => {
    const deep = `${'*_~'.repeat(40)}x${'~_*'.repeat(40)}`
    expect(() => parseMrkdwn(deep)).not.toThrow()
    expect(() => parseMrkdwn('*a '.repeat(3000))).not.toThrow()
  })
})
