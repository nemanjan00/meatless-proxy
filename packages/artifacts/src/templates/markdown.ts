import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'
import { slug, textOf } from './text.ts'

export interface Heading {
  level: 2 | 3
  id: string
  /** Escaped HTML text of the heading. */
  html: string
}

const CALLOUTS: Record<string, string> = {
  NOTE: 'Note',
  TIP: 'Tip',
  IMPORTANT: 'Important',
  WARNING: 'Warning',
  CAUTION: 'Caution',
}

/**
 * Markdown to HTML for the harness's pages: GitHub-flavoured (tables, task lists, strikethrough, autolinks), raw HTML
 * escaped and unsafe link protocols dropped (micromark's defaults). Then, on its safe output only: heading ids and
 * anchors, GitHub callouts (`> [!NOTE]`), tables in their own scroll container, lazy images.
 */
export function renderMarkdown(markdown: string, opts: { anchors?: boolean } = {}): { html: string; headings: Heading[] } {
  let html = micromark(markdown, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })
  const headings: Heading[] = []
  const used = new Set<string>()
  if (opts.anchors !== false)
    html = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_m, lvl: string, inner: string) => {
      const base = slug(textOf(inner)) || 'section'
      let id = base
      for (let n = 2; used.has(id); n++) id = `${base}-${n}`
      used.add(id)
      headings.push({ level: Number(lvl) as 2 | 3, id, html: inner })
      return `<h${lvl} id="${id}"><a class="kit-anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${inner}</h${lvl}>`
    })
  html = html.replace(
    /<blockquote>\n<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]([^\n<]*)(?:\n|<\/p>)/g,
    (_m, kind: string, rest: string) => {
      const title = rest.trim() || CALLOUTS[kind]!
      const closed = _m.endsWith('</p>')
      return `<blockquote class="kit-callout kit-${kind.toLowerCase()}">\n<p class="kit-callout-title">${title}</p>${closed ? '' : '\n<p>'}`
    },
  )
  // A callout's own blockquote isn't a quote: drop the generic quote style for it.
  html = html.replace(/<blockquote class="kit-callout/g, '<div role="note" class="kit-callout')
  html = fixCalloutEnds(html)
  html = html.replace(/<table>/g, '<div class="kit-scroll"><table>').replace(/<\/table>/g, '</table></div>')
  html = html.replace(/<img /g, '<img loading="lazy" ')
  return { html, headings }
}

/** Callouts opened as `<div role="note">` close with `</div>` instead of their `</blockquote>`. */
function fixCalloutEnds(html: string): string {
  const out: string[] = []
  const stack: boolean[] = []
  const re = /<div role="note" class="kit-callout[^"]*">|<blockquote>|<\/blockquote>/g
  let last = 0
  for (const m of html.matchAll(re)) {
    out.push(html.slice(last, m.index))
    last = m.index! + m[0].length
    if (m[0] === '</blockquote>') {
      const callout = stack.pop()
      out.push(callout ? '</div>' : '</blockquote>')
    } else {
      stack.push(m[0].startsWith('<div'))
      out.push(m[0])
    }
  }
  out.push(html.slice(last))
  return out.join('').replace(/<p><\/p>/g, '')
}

/** Markdown without a leading `# Title` that repeats the page's title. */
export function dropTitleHeading(markdown: string, title: string): string {
  const m = /^\s*#\s+(.+?)\s*#*\s*(?:\n|$)/.exec(markdown)
  if (!m) return markdown
  const norm = (s: string) => s.replace(/[*_`]/g, '').trim().toLowerCase()
  return norm(m[1]!) === norm(title) ? markdown.slice(m[0].length) : markdown
}
