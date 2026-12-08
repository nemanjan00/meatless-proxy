import { describe, expect, it } from 'vitest'
import { escapeHtml, escapeMarkdownV2, markdownToTelegramHtml, splitMessage } from '../src/index.ts'

describe('markdown to Telegram HTML', () => {
  it('escapes everything that would be markup', () => {
    expect(escapeHtml('a < b && c > d')).toBe('a &lt; b &amp;&amp; c &gt; d')
    expect(markdownToTelegramHtml('<script>alert(1)</script> & co')).toBe('&lt;script&gt;alert(1)&lt;/script&gt; &amp; co')
  })

  it('converts the common Markdown', () => {
    expect(markdownToTelegramHtml('**bold** and _italic_ and *also* ~~gone~~')).toBe(
      '<b>bold</b> and <i>italic</i> and <i>also</i> <s>gone</s>',
    )
    expect(markdownToTelegramHtml('# Title\n- one\n- two')).toBe('<b>Title</b>\n• one\n• two')
    expect(markdownToTelegramHtml('> quoted\n> more\nafter')).toBe('<blockquote>quoted\nmore</blockquote>\nafter')
    expect(markdownToTelegramHtml('see [the docs](https://example.com/a?b=1&c=2)')).toBe(
      'see <a href="https://example.com/a?b=1&amp;c=2">the docs</a>',
    )
  })

  it('leaves code alone, and snake_case and arithmetic too', () => {
    expect(markdownToTelegramHtml('run `a_b * c <d>`')).toBe('run <code>a_b * c &lt;d&gt;</code>')
    expect(markdownToTelegramHtml('```ts\nconst x = a < b && **c**\n```')).toBe(
      '<pre><code class="language-ts">const x = a &lt; b &amp;&amp; **c**</code></pre>',
    )
    expect(markdownToTelegramHtml('my_var_name and 2 * 3 * 4')).toBe('my_var_name and 2 * 3 * 4')
  })

  it('keeps links it should not trust as text', () => {
    expect(markdownToTelegramHtml('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))')
  })

  it('escapes for MarkdownV2 too', () => {
    expect(escapeMarkdownV2('1.5 * (a_b) - c!')).toBe('1\\.5 \\* \\(a\\_b\\) \\- c\\!')
  })
})

describe('splitting long messages', () => {
  it('keeps short texts whole and cuts long ones at line breaks', () => {
    expect(splitMessage('hello')).toEqual(['hello'])
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(60)}`)
    const pieces = splitMessage(lines.join('\n'), 1000)
    expect(pieces.length).toBeGreaterThan(5)
    expect(pieces.every((p) => p.length <= 1000)).toBe(true)
    expect(pieces.join('\n')).toBe(lines.join('\n'))
  })

  it('closes and reopens a code fence cut in two', () => {
    const code = ['```js', ...Array.from({ length: 50 }, (_, i) => `const v${i} = ${'1'.repeat(30)}`), '```'].join('\n')
    const pieces = splitMessage(code, 600)
    expect(pieces.length).toBeGreaterThan(1)
    for (const p of pieces) expect((p.match(/```/g) ?? []).length % 2).toBe(0)
  })

  it('cuts a single line longer than a piece', () => {
    const pieces = splitMessage('y'.repeat(2500), 1000)
    expect(pieces.every((p) => p.length <= 1000)).toBe(true)
    expect(pieces.join('')).toBe('y'.repeat(2500))
  })
})
