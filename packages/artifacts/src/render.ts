import { renderDoc } from './templates/doc.ts'
import { byline, header, shell } from './templates/page.ts'
import { renderSheet, normalizeSheet } from './templates/sheet.ts'
import { escapeHtml, parseDelimited } from './templates/text.ts'

/**
 * Pages the harness makes for artifacts that aren't HTML: a Markdown document (the doc type's page), a CSV or TSV file
 * as a read-only sheet, and anything else as a page with its name, size and a download. Nothing from the content is
 * ever HTML (Markdown's raw HTML is escaped, `javascript:` links are dropped); their only scripts are the kit's.
 */

export { escapeHtml, parseDelimited }

const DEFAULT_KIT = '_kit/'

/** A Markdown document as a page (GitHub-flavoured: tables, task lists, strikethrough, autolinks, callouts). */
export function renderMarkdownPage(
  markdown: string,
  opts: { title: string; description?: string; author?: string; date?: string; version?: number; kitBase?: string },
): string {
  const { kitBase, ...rest } = opts
  return renderDoc(markdown, { ...rest, kitBase: kitBase ?? DEFAULT_KIT, entryName: 'index.md' })
}

/** Rows a table page shows; the rest is in the download. */
export const TABLE_MAX_ROWS = 5000

/** A CSV or TSV file as a read-only sheet: the first row is the header, at most `TABLE_MAX_ROWS` rows. */
export function renderTablePage(
  text: string,
  opts: { title: string; name: string; delimiter?: string; downloadHref?: string; kitBase?: string },
): string {
  const delimiter = opts.delimiter ?? (/\.tsv$/i.test(opts.name) ? '\t' : ',')
  const rows = parseDelimited(text, delimiter, TABLE_MAX_ROWS + 2)
  const [head = [], ...body] = rows
  const shown = body.slice(0, TABLE_MAX_ROWS)
  const sheet = normalizeSheet({ content: [head, ...shown] })
  const more = body.length > TABLE_MAX_ROWS ? [`<span>showing the first ${TABLE_MAX_ROWS} rows</span>`] : []
  const download = opts.downloadHref ? [`<a href="${escapeHtml(opts.downloadHref)}">Download ${escapeHtml(opts.name)}</a>`] : []
  return renderSheet(
    sheet,
    { title: opts.title, kitBase: opts.kitBase ?? DEFAULT_KIT, entryName: opts.name },
    { eyebrow: opts.name, extra: [...more, ...download], table: true },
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
  kitBase?: string
  date?: string
}): string {
  const ext = /\.([a-z0-9]{1,6})$/i.exec(opts.name)?.[1] ?? 'file'
  const body = `<main class="kit-page kit-narrow">
${header({ title: opts.title, byline: byline({ date: opts.date }) })}
<div class="kit-card kit-fileinfo"><div class="kit-fileicon">${escapeHtml(ext)}</div><div class="kit-file-main"><div class="kit-file-name">${escapeHtml(opts.name)}</div><div class="kit-muted kit-file-meta">${human(opts.size)} · ${escapeHtml(opts.mime)}</div></div><a class="kit-btn kit-primary" href="${escapeHtml(opts.downloadHref)}">Download</a></div>
${opts.imageSrc ? `<figure class="kit-file-image"><img src="${escapeHtml(opts.imageSrc)}" alt="${escapeHtml(opts.name)}"></figure>` : ''}
</main>`
  return shell({ title: opts.title, kitBase: opts.kitBase ?? DEFAULT_KIT, kind: 'file', body })
}
