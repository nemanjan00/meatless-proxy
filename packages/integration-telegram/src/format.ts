/**
 * Text for Telegram. Models write Markdown; Telegram's own Markdown modes fail on any stray
 * `_` or `*` ("can't parse entities"), so messages are sent as HTML instead: everything is
 * escaped first, then the common Markdown (bold, italic, code, links, headings, lists, quotes)
 * becomes Telegram's few HTML tags. A message Telegram still can't parse is sent again as plain text.
 */

/** Telegram's limit for a message's text, in characters (after entities are parsed). */
export const TELEGRAM_MAX_TEXT = 4096
/** Longest piece of Markdown sent as one message: room for the tags it turns into. */
export const CHUNK_CHARS = 3500

/** `&`, `<` and `>` as entities: Telegram's HTML needs nothing else escaped. */
export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const escapeAttr = (s: string) => escapeHtml(s).replace(/"/g, '&quot;')

/** Characters MarkdownV2 wants escaped outside entities (https://core.telegram.org/bots/api#markdownv2-style). */
export const escapeMarkdownV2 = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&')

const SAFE_LINK = /^(https?:\/\/|tg:\/\/|mailto:)/i

/** Markdown (as models write it) to Telegram HTML. The result is safe to send with `parse_mode: 'HTML'`. */
export function markdownToTelegramHtml(md: string): string {
  const kept: string[] = []
  const keep = (html: string) => `\uE000${kept.push(html) - 1}\uE000`
  let s = md.replace(/\uE000/g, '')
  // Code first: nothing inside it is markup.
  s = s.replace(/```([\w+-]*)[ \t]*\n?([\s\S]*?)```/g, (_, lang: string, code: string) =>
    keep(
      lang
        ? `<pre><code class="language-${escapeAttr(lang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`
        : `<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`,
    ),
  )
  s = s.replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${escapeHtml(code)}</code>`))
  // Links before escaping, so their URLs stay whole; the text inside is escaped with the rest later.
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, text: string, url: string) =>
    SAFE_LINK.test(url) ? `${keep(`<a href="${escapeAttr(url)}">`)}${text}${keep('</a>')}` : whole,
  )
  s = escapeHtml(s)
  // Lines: headings, list bullets, quotes.
  const lines = s.split('\n').map((line) => {
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) return `<b>${heading[1]}</b>`
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    if (bullet) return `${bullet[1]}• ${bullet[2]}`
    return line
  })
  // Consecutive `> ` lines (escaped to `&gt; `) are one quote.
  const out: string[] = []
  let quote: string[] = []
  const flush = () => {
    if (quote.length) out.push(`<blockquote>${quote.join('\n')}</blockquote>`)
    quote = []
  }
  for (const line of lines) {
    const q = /^&gt;\s?(.*)$/.exec(line)
    if (q) quote.push(q[1]!)
    else {
      flush()
      out.push(line)
    }
  }
  flush()
  s = out.join('\n')
  s = s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<b>$1</b>')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '<b>$1</b>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<s>$1</s>')
    // Single `*` or `_` only around words, so snake_case and 2 * 3 stay as they are.
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1<i>$2</i>')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1<i>$2</i>')
  return s.replace(/\uE000(\d+)\uE000/g, (_, i: string) => kept[Number(i)]!)
}

/**
 * Splits Markdown into pieces of at most `max` characters, at line breaks where it can. A code
 * fence cut in two is closed at the end of one piece and opened again in the next.
 */
export function splitMessage(text: string, max = CHUNK_CHARS): string[] {
  if (text.length <= max) return [text]
  const pieces: string[] = []
  let current = ''
  let fence: string | null = null
  const push = () => {
    if (!current) return
    pieces.push(fence !== null ? `${current}\n\`\`\`` : current)
    current = fence !== null ? `\`\`\`${fence}` : ''
  }
  for (const raw of text.split('\n')) {
    let line = raw
    // A line longer than a piece is cut where it must.
    while (line.length > max - 8) {
      push()
      pieces.push(line.slice(0, max - 8))
      line = line.slice(max - 8)
    }
    if (current.length + line.length + 1 > max - 4) push()
    current = current ? `${current}\n${line}` : line
    const f = /^\s*```([\w+-]*)/.exec(line)
    if (f) fence = fence === null ? (f[1] ?? '') : null
  }
  if (current) pieces.push(current)
  return pieces.filter((p) => p.trim() !== '')
}

/** Whether a Telegram error is about the message's markup, so it's worth sending as plain text. */
export const isParseError = (description: string | undefined) =>
  !!description && /can't parse entities|unsupported start tag|can't find end tag/i.test(description)
