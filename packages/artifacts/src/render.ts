import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'

/**
 * Pages the harness makes for artifacts that aren't HTML: a Markdown document rendered to a styled page, a CSV or TSV
 * file as a table, and anything else as a page with its name, size and a download. They are static: no script, and
 * nothing from the content is ever HTML (Markdown's raw HTML is escaped, `javascript:` links are dropped).
 */

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** Readable on its own, light or dark by the viewer's setting: the harness's palette, no fonts to load. */
const STYLE = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #282a30; --muted: #6f6e77; --border: #e9e8ea; --code: #f4f2f4; --link: #5e6ad2; }
@media (prefers-color-scheme: dark) { :root { --bg: #08090a; --fg: #f7f8f8; --muted: #8a8f98; --border: #23252a; --code: #141516; --link: #828fff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; letter-spacing: -0.011em; }
main { max-width: 760px; margin: 0 auto; padding: 32px 24px 64px; }
main.wide { max-width: none; }
h1, h2, h3, h4 { line-height: 1.33; letter-spacing: -0.012em; font-weight: 590; margin: 1.6em 0 0.6em; }
h1 { font-size: 24px; margin-top: 0; } h2 { font-size: 20px; } h3 { font-size: 17px; }
p, ul, ol, blockquote, table, pre { margin: 0 0 1em; }
a { color: var(--link); }
img { max-width: 100%; height: auto; }
code, pre { font-family: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace; font-size: 13px; }
code { background: var(--code); padding: 1px 4px; border-radius: 4px; }
pre { background: var(--code); padding: 12px 14px; border-radius: 8px; overflow: auto; }
pre code { background: none; padding: 0; }
blockquote { border-left: 3px solid var(--border); padding-left: 12px; color: var(--muted); }
table { border-collapse: collapse; font-size: 13px; }
th, td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--code); font-weight: 590; position: sticky; top: 0; }
.meta { color: var(--muted); font-size: 13px; margin-bottom: 16px; }
.scroll { overflow: auto; max-height: calc(100vh - 120px); border: 1px solid var(--border); border-radius: 8px; }
.scroll table { margin: 0; } .scroll th, .scroll td { border-top: 0; border-left: 0; }
.button { display: inline-block; padding: 6px 12px; border-radius: 6px; background: #5e6ad2; color: #fff; text-decoration: none; font-size: 13px; }
`

function page(title: string, body: string, opts: { wide?: boolean } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main${opts.wide ? ' class="wide"' : ''}>${body}</main></body></html>`
}

/** A Markdown document as a page (GitHub-flavoured: tables, task lists, strikethrough, autolinks). */
export function renderMarkdownPage(markdown: string, opts: { title: string }): string {
  const html = micromark(markdown, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })
  return page(opts.title, html)
}

/** Splits delimited text into rows, with quoted fields (`"a, b"`, `""` for a quote) as in RFC 4180. */
export function parseDelimited(text: string, delimiter: string, maxRows = Number.POSITIVE_INFINITY): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = 0
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  while (i < src.length) {
    const ch = src[i]!
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"' && field === '') {
      quoted = true
      i++
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
      i++
    } else if (ch === '\n' || ch === '\r') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (rows.length >= maxRows) return rows
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1
    } else {
      field += ch
      i++
    }
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** Rows a table page shows; the rest is in the download. */
export const TABLE_MAX_ROWS = 5000

/** A CSV or TSV file as a table page: the first row is the header, at most `TABLE_MAX_ROWS` rows. */
export function renderTablePage(
  text: string,
  opts: { title: string; name: string; delimiter?: string; downloadHref?: string },
): string {
  const delimiter = opts.delimiter ?? (/\.tsv$/i.test(opts.name) ? '\t' : ',')
  const rows = parseDelimited(text, delimiter, TABLE_MAX_ROWS + 2)
  const [head = [], ...body] = rows
  const shown = body.slice(0, TABLE_MAX_ROWS)
  const width = Math.max(head.length, ...shown.map((r) => r.length))
  const cells = (r: string[], tag: 'th' | 'td') =>
    Array.from({ length: width }, (_, i) => `<${tag}>${escapeHtml(r[i] ?? '')}</${tag}>`).join('')
  const more = body.length > TABLE_MAX_ROWS ? ` · showing the first ${TABLE_MAX_ROWS} rows` : ''
  const download = opts.downloadHref ? ` · <a href="${escapeHtml(opts.downloadHref)}">Download ${escapeHtml(opts.name)}</a>` : ''
  return page(
    opts.title,
    `<h1>${escapeHtml(opts.title)}</h1><div class="meta">${escapeHtml(opts.name)} · ${shown.length} rows${more}${download}</div>
<div class="scroll"><table><thead><tr>${cells(head, 'th')}</tr></thead><tbody>${shown.map((r) => `<tr>${cells(r, 'td')}</tr>`).join('')}</tbody></table></div>`,
    { wide: true },
  )
}

const human = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`

/** Any other file: its name, size and type, an image shown, and a download. */
export function renderFilePage(opts: {
  title: string
  name: string
  size: number
  mime: string
  /** Relative URL of the file itself, for an image to show. */
  imageSrc?: string
  downloadHref: string
}): string {
  return page(
    opts.title,
    `<h1>${escapeHtml(opts.title)}</h1><div class="meta">${escapeHtml(opts.name)} · ${human(opts.size)} · ${escapeHtml(opts.mime)}</div>
${opts.imageSrc ? `<p><img src="${escapeHtml(opts.imageSrc)}" alt="${escapeHtml(opts.name)}"></p>` : ''}
<p><a class="button" href="${escapeHtml(opts.downloadHref)}">Download</a></p>`,
  )
}
