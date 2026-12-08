import type { ReactNode } from 'react'
import { emojiFor } from '@/lib/emoji.ts'
import { cn } from '@/lib/utils.ts'

/**
 * Slack's mrkdwn (https://docs.slack.dev/messaging/formatting-message-text) as React elements: *bold*,
 * _italic_, ~strike~, `code`, ```blocks```, > quotes, lists, <url|label> links, <@U…> mentions, <#C…|name>
 * channels, <!here>, and :emoji: shortcodes. The common Markdown a model writes instead (**bold**,
 * [label](url), - lists) reads the same, since Slack gets it converted. Nothing is ever set as HTML: the text
 * is parsed into nodes and every piece of it reaches the page as a React text child, and only http(s) and
 * mailto links become links.
 */

export type MrkdwnInline =
  | { t: 'text'; text: string }
  | { t: 'bold' | 'italic' | 'strike'; children: MrkdwnInline[] }
  | { t: 'code'; text: string }
  | { t: 'link'; url: string; children: MrkdwnInline[] }
  | { t: 'user'; id: string; name?: string }
  | { t: 'channel'; id: string; name?: string }
  | { t: 'broadcast'; name: string }
  | { t: 'emoji'; name: string; char: string }
  | { t: 'br' }

export type MrkdwnBlock =
  | { t: 'p'; children: MrkdwnInline[] }
  | { t: 'pre'; text: string }
  | { t: 'quote'; children: MrkdwnBlock[] }
  | { t: 'list'; ordered: boolean; items: MrkdwnInline[][] }

/** How deep formatting may nest (`*_~x~_*`); deeper markers are text. */
const MAX_DEPTH = 6

/** Slack's three escapes, back to characters (for text only: markup was read before). */
export const decodeEntities = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** A link target that may be followed: http(s) or mailto, as a normalised URL; null for anything else. */
export function safeUrl(url: string): string | null {
  const raw = decodeEntities(url.trim())
  try {
    const u = new URL(raw)
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null
  } catch {
    return null
  }
}

const WORD = /[\p{L}\p{N}]/u
const isWord = (c: string | undefined) => !!c && WORD.test(c)
const isSpace = (c: string | undefined) => !c || /\s/.test(c)

const ANGLE = /<([^<>\n]{1,2000})>/y
const NAMED_MENTION = /@([^@()\n<>]{1,60}?) \(slack ([UW][A-Z0-9]+)\)/y
const SHORTCODE = /:([a-z0-9_+-]+(?:::skin-tone-\d)?):/y
const BARE_URL = /https?:\/\/[^\s<>]+/y
const MD_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/y
const MD_BOLD = /\*\*(?=\S)([^\n]*?\S)\*\*/y
const MD_STRIKE = /~~(?=\S)([^\n]*?\S)~~/y

const at = (re: RegExp, s: string, i: number) => {
  re.lastIndex = i
  return re.exec(s)
}

/** What `<…>` holds: a mention, a channel, a broadcast, a date's fallback text, or a link. Null: plain text. */
function angle(inner: string, depth: number): MrkdwnInline | MrkdwnInline[] | null {
  let m = /^@([UW][A-Z0-9]+)(?:\|([^>]*))?$/.exec(inner)
  if (m) return { t: 'user', id: m[1]!, ...(m[2] ? { name: m[2] } : {}) }
  m = /^#([CG][A-Z0-9]+)(?:\|([^>]*))?$/.exec(inner)
  if (m) return { t: 'channel', id: m[1]!, ...(m[2] ? { name: m[2] } : {}) }
  m = /^!(here|channel|everyone)(?:\|[^>]*)?$/.exec(inner)
  if (m) return { t: 'broadcast', name: m[1]! }
  m = /^!subteam\^[A-Z0-9]+(?:\|@?([^>]*))?$/.exec(inner)
  if (m) return { t: 'broadcast', name: m[1] || 'group' }
  m = /^!date\^[^|]*\|(.*)$/.exec(inner)
  if (m) return { t: 'text', text: decodeEntities(m[1]!) }
  m = /^((?:https?|mailto):[^|\s]+)(?:\|(.*))?$/.exec(inner)
  if (m) {
    const url = safeUrl(m[1]!)
    const label = m[2] ? parseInline(m[2], depth + 1) : [{ t: 'text' as const, text: decodeEntities(m[1]!) }]
    return url ? { t: 'link', url, children: label } : label
  }
  return null
}

/** The closing marker of `*bold*`, `_italic_` or `~strike~` opened at `i`, or -1. */
function closing(s: string, i: number, c: string): number {
  if (isWord(s[i - 1]) || s[i - 1] === c || isSpace(s[i + 1]) || s[i + 1] === c) return -1
  for (let j = i + 2; j < s.length; j++) {
    if (s[j] === '\n') return -1
    if (s[j] === c && !isSpace(s[j - 1]) && !isWord(s[j + 1])) return j
  }
  return -1
}

/** One line's (or one paragraph's) inline formatting. `plain`: only links and line breaks (Telegram text). */
export function parseInline(s: string, depth = 0, plain = false): MrkdwnInline[] {
  const out: MrkdwnInline[] = []
  let buf = ''
  const flush = () => {
    if (buf) out.push({ t: 'text', text: decodeEntities(buf) })
    buf = ''
  }
  const push = (n: MrkdwnInline | MrkdwnInline[]) => {
    flush()
    if (Array.isArray(n)) out.push(...n)
    else out.push(n)
  }
  const nest = depth < MAX_DEPTH
  let i = 0
  while (i < s.length) {
    const c = s[i]!
    if (c === '\n') {
      push({ t: 'br' })
      i++
      continue
    }
    if (c === 'h' && !isWord(s[i - 1])) {
      const m = at(BARE_URL, s, i)
      if (m) {
        // Sentence punctuation after a link isn't part of it.
        const raw = m[0].replace(/[.,;:!?)\]'"]+$/, '')
        const url = safeUrl(raw)
        if (url) {
          push({ t: 'link', url, children: [{ t: 'text', text: decodeEntities(raw) }] })
          i += raw.length
          continue
        }
      }
    }
    if (plain) {
      buf += c
      i++
      continue
    }
    if (c === '`') {
      const j = s.indexOf('`', i + 1)
      if (j > i + 1 && !s.slice(i + 1, j).includes('\n')) {
        push({ t: 'code', text: decodeEntities(s.slice(i + 1, j)) })
        i = j + 1
        continue
      }
    }
    if (c === '<') {
      const m = at(ANGLE, s, i)
      const node = m ? angle(m[1]!, depth) : null
      if (m && node) {
        push(node)
        i += m[0].length
        continue
      }
    }
    if (c === '@' && !isWord(s[i - 1])) {
      const m = at(NAMED_MENTION, s, i)
      if (m) {
        push({ t: 'user', id: m[2]!, name: m[1]! })
        i += m[0].length
        continue
      }
    }
    if (c === ':' && !isWord(s[i - 1])) {
      const m = at(SHORTCODE, s, i)
      const char = m ? emojiFor(m[1]!) : undefined
      if (m && char) {
        push({ t: 'emoji', name: m[1]!, char })
        i += m[0].length
        continue
      }
    }
    if (c === '[') {
      const m = at(MD_LINK, s, i)
      const url = m ? safeUrl(m[2]!) : null
      if (m && url) {
        push({ t: 'link', url, children: parseInline(m[1]!, depth + 1) })
        i += m[0].length
        continue
      }
    }
    if (nest && (c === '*' || c === '~') && s[i + 1] === c && !isWord(s[i - 1])) {
      const m = at(c === '*' ? MD_BOLD : MD_STRIKE, s, i)
      if (m) {
        push({ t: c === '*' ? 'bold' : 'strike', children: parseInline(m[1]!, depth + 1) })
        i += m[0].length
        continue
      }
    }
    if (nest && (c === '*' || c === '_' || c === '~')) {
      const j = closing(s, i, c)
      if (j > 0) {
        const t = c === '*' ? 'bold' : c === '_' ? 'italic' : 'strike'
        push({ t, children: parseInline(s.slice(i + 1, j), depth + 1) })
        i = j + 1
        continue
      }
    }
    buf += c
    i++
  }
  flush()
  return out
}

const QUOTE = /^(?:&gt;|>)(?!>>) ?(.*)$/
const QUOTE_REST = /^(?:&gt;&gt;&gt;|>>>) ?(.*)$/
const BULLET = /^\s*(?:[•◦▪‣-]|\*(?=\s))\s+(.*)$/
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/

/** Lines outside code blocks: quotes, lists and paragraphs (a blank line ends one). */
function parseLines(text: string, plain: boolean, depth: number): MrkdwnBlock[] {
  const lines = text.split('\n')
  const blocks: MrkdwnBlock[] = []
  let para: string[] = []
  const endPara = () => {
    if (para.length) blocks.push({ t: 'p', children: parseInline(para.join('\n'), 0, plain) })
    para = []
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!plain && depth < 3) {
      const rest = QUOTE_REST.exec(line)
      if (rest) {
        endPara()
        blocks.push({ t: 'quote', children: parseLines([rest[1]!, ...lines.slice(i + 1)].join('\n'), plain, depth + 1) })
        return blocks
      }
      if (QUOTE.test(line)) {
        endPara()
        const inner: string[] = []
        while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(QUOTE.exec(lines[i++]!)![1]!)
        blocks.push({ t: 'quote', children: parseLines(inner.join('\n'), plain, depth + 1) })
        continue
      }
      const kind = BULLET.test(line) ? 'ul' : NUMBERED.test(line) ? 'ol' : null
      if (kind) {
        endPara()
        const re = kind === 'ul' ? BULLET : NUMBERED
        const items: MrkdwnInline[][] = []
        while (i < lines.length && re.test(lines[i]!)) items.push(parseInline(re.exec(lines[i++]!)![1]!))
        blocks.push({ t: 'list', ordered: kind === 'ol', items })
        continue
      }
    }
    if (!line.trim()) endPara()
    else para.push(line)
    i++
  }
  endPara()
  return blocks
}

/** Parses mrkdwn into blocks. `plain`: text with no markup (only links are found), like a Telegram message. */
export function parseMrkdwn(text: string, opts: { plain?: boolean } = {}): MrkdwnBlock[] {
  const src = text.replace(/\r\n?/g, '\n')
  if (opts.plain) return parseLines(src, true, 0)
  const blocks: MrkdwnBlock[] = []
  src.split(/```([\s\S]*?)```/).forEach((part, i) => {
    if (i % 2 === 1) blocks.push({ t: 'pre', text: decodeEntities(part.replace(/^\n|\n$/g, '')) })
    else blocks.push(...parseLines(part, false, 0))
  })
  return blocks
}

/** Mrkdwn as plain text (for one-line previews): markup gone, mentions and channels by name, emoji as characters. */
export function mrkdwnToText(text: string, names: MrkdwnNames = {}): string {
  const inline = (ns: MrkdwnInline[]): string =>
    ns
      .map((n) => {
        switch (n.t) {
          case 'text':
          case 'code':
            return n.text
          case 'br':
            return ' '
          case 'user':
            return `@${names.user?.(n.id) ?? n.name ?? n.id}`
          case 'channel':
            return `#${n.name ?? names.channel?.(n.id)?.replace(/^#/, '') ?? n.id}`
          case 'broadcast':
            return `@${n.name}`
          case 'emoji':
            return n.char
          default:
            return inline(n.children)
        }
      })
      .join('')
  const block = (b: MrkdwnBlock): string =>
    b.t === 'p'
      ? inline(b.children)
      : b.t === 'pre'
        ? b.text
        : b.t === 'quote'
          ? b.children.map(block).join(' ')
          : b.items.map(inline).join(' ')
  return parseMrkdwn(text).map(block).join(' ').replace(/\s+/g, ' ').trim()
}

/** How mentions and channels read: names for ids the page knows. */
export interface MrkdwnNames {
  user?(id: string): string | undefined
  channel?(id: string): string | undefined
}

const MENTION = 'rounded-sm bg-accent-tint px-0.5 font-medium text-[#828fff]'

function Inline({ nodes, names }: { nodes: MrkdwnInline[]; names: MrkdwnNames }): ReactNode {
  return nodes.map((n, i) => {
    const key = i
    switch (n.t) {
      case 'text':
        return n.text
      case 'br':
        return <br key={key} />
      case 'bold':
        return (
          <strong key={key} className="font-semibold">
            <Inline nodes={n.children} names={names} />
          </strong>
        )
      case 'italic':
        return (
          <em key={key}>
            <Inline nodes={n.children} names={names} />
          </em>
        )
      case 'strike':
        return (
          <s key={key}>
            <Inline nodes={n.children} names={names} />
          </s>
        )
      case 'code':
        return (
          <code key={key} className="rounded-sm border bg-level-2 px-1 py-px font-mono text-[0.85em] text-fg-secondary">
            {n.text}
          </code>
        )
      case 'link':
        return (
          <a
            key={key}
            href={n.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="break-words text-[#828fff] underline-offset-2 hover:underline"
          >
            <Inline nodes={n.children} names={names} />
          </a>
        )
      case 'user': {
        const name = names.user?.(n.id) ?? n.name
        return (
          <span key={key} className={MENTION} title={`Slack user ${n.id}`} data-testid="mrkdwn-mention">
            @{name ?? n.id}
          </span>
        )
      }
      case 'channel': {
        const name = n.name ?? names.channel?.(n.id)?.replace(/^#/, '')
        return (
          <span key={key} className={MENTION} title={`Slack channel ${n.id}`}>
            #{name ?? n.id}
          </span>
        )
      }
      case 'broadcast':
        return (
          <span key={key} className={cn(MENTION, 'text-[var(--yellow)] bg-[var(--yellow)]/10')}>
            @{n.name}
          </span>
        )
      case 'emoji':
        return (
          <span key={key} role="img" aria-label={`:${n.name}:`} title={`:${n.name}:`}>
            {n.char}
          </span>
        )
      default:
        return null
    }
  })
}

function Blocks({ blocks, names }: { blocks: MrkdwnBlock[]; names: MrkdwnNames }): ReactNode {
  return blocks.map((b, i) => {
    const key = i
    switch (b.t) {
      case 'p':
        return (
          <p key={key} className="break-words">
            <Inline nodes={b.children} names={names} />
          </p>
        )
      case 'pre':
        return (
          <pre
            key={key}
            className="max-h-80 overflow-auto rounded-md border bg-level-2 px-2.5 py-2 font-mono text-micro whitespace-pre-wrap text-fg-secondary"
          >
            {b.text}
          </pre>
        )
      case 'quote':
        return (
          <blockquote key={key} className="flex flex-col gap-1 border-l-[3px] border-border pl-3 text-fg-secondary">
            <Blocks blocks={b.children} names={names} />
          </blockquote>
        )
      case 'list': {
        const List = b.ordered ? 'ol' : 'ul'
        return (
          <List key={key} className={cn('flex flex-col gap-0.5 pl-5', b.ordered ? 'list-decimal' : 'list-disc')}>
            {b.items.map((it, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: items have no identity of their own
              <li key={j} className="break-words">
                <Inline nodes={it} names={names} />
              </li>
            ))}
          </List>
        )
      }
      default:
        return null
    }
  })
}

/** Renders Slack mrkdwn (or plain text with `plain`) safely: see the module comment. */
export function Mrkdwn({
  text,
  className,
  names = {},
  plain = false,
}: {
  text: string
  className?: string
  names?: MrkdwnNames
  plain?: boolean
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)} data-testid="mrkdwn">
      <Blocks blocks={parseMrkdwn(text, { plain })} names={names} />
    </div>
  )
}
