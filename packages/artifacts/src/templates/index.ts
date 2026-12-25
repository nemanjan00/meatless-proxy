import type { ArtifactCapabilities, ArtifactKind } from '@mp/api'
import { ValidationError } from '@mp/core'
import { prepareData, renderData } from './data.ts'
import { prepareDoc, renderDoc } from './doc.ts'
import { prepareForm, renderForm } from './form.ts'
import { hasCapabilities, sdkTag } from './page.ts'
import { normalizeSheet, prepareSheet, renderSheet, type Sheet } from './sheet.ts'
import { prepareSlides, renderSlides } from './slides.ts'
import { escapeHtml } from './text.ts'
import { prepareWhiteboard, renderWhiteboard } from './whiteboard.ts'
import type { PreparedTemplate, RenderContext, TemplateInput, TemplateType } from './types.ts'

/**
 * Artifact types the harness supplies a page for (docs/spec.md#artifact-types). The employee fills data (Markdown, a
 * JSON spec, CSV/rows); the harness stores it as the version's entry file and renders the page at serve time with the
 * design kit (`_kit/`): the same version looks better when the kit does.
 */

export type { PreparedTemplate, RenderContext, TemplateInput, TemplateType } from './types.ts'
export { CHART_TYPES, normalizeDataSpec, type DataSpec } from './data.ts'
export { FORM_COLLECTION, formCapabilities, normalizeForm, type FormSpec } from './form.ts'
export { renderMarkdown } from './markdown.ts'
export { inferColumnType, normalizeSheet, SHEET_MAX_ROWS, type Sheet, type SheetColumn, sheetCsv } from './sheet.ts'
export { deckFrontMatter, isTitleSlide, parseSlides, type Slide } from './slides.ts'
export { escapeHtml, formatNumber, jsonForScript, parseDelimited, parseNumber } from './text.ts'
export { normalizeBoard, type BoardSpec } from './whiteboard.ts'

export const TEMPLATE_TYPES: readonly TemplateType[] = ['data', 'doc', 'sheet', 'slides', 'form', 'whiteboard']

/** Other names the employee may use for a type. */
export const TEMPLATE_ALIASES: Record<string, TemplateType> = {
  dashboard: 'data',
  report: 'data',
  document: 'doc',
  spreadsheet: 'sheet',
  table: 'sheet',
  deck: 'slides',
  presentation: 'slides',
  survey: 'form',
  board: 'whiteboard',
  canvas: 'whiteboard',
}

/** The type a name means, or null. */
export function templateType(name: string): TemplateType | null {
  const n = name.trim().toLowerCase()
  return (TEMPLATE_TYPES as readonly string[]).includes(n) ? (n as TemplateType) : (TEMPLATE_ALIASES[n] ?? null)
}

/** Checks and normalizes the employee's input into the version's files. Throws `ValidationError` with what to fix. */
export function prepareTemplate(type: TemplateType, input: TemplateInput): PreparedTemplate {
  switch (type) {
    case 'doc':
      return prepareDoc(input)
    case 'data':
      return prepareData(input)
    case 'sheet':
      return prepareSheet(input)
    case 'slides':
      return prepareSlides(input)
    case 'form':
      return prepareForm(input)
    case 'whiteboard':
      return prepareWhiteboard(input)
    default:
      throw new ValidationError(`no artifact type ${String(type)}: one of ${TEMPLATE_TYPES.join(', ')}`)
  }
}

const extOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''

/** Whether the harness renders a page for this kind and entry (a typed artifact, Markdown, a CSV or TSV file). */
export function rendersPage(kind: ArtifactKind, entry: string): boolean {
  if (
    kind === 'doc' ||
    kind === 'data' ||
    kind === 'sheet' ||
    kind === 'slides' ||
    kind === 'form' ||
    kind === 'whiteboard' ||
    kind === 'markdown'
  )
    return true
  return kind === 'file' && (extOf(entry) === 'csv' || extOf(entry) === 'tsv')
}

/** A page saying the artifact's data couldn't be shown (it was checked at publishing; this is a safety net). */
function brokenPage(ctx: RenderContext, why: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(ctx.title)}</title><link rel="stylesheet" href="${escapeHtml(ctx.kitBase)}kit.css"></head><body><main class="kit-page kit-narrow"><h1>${escapeHtml(ctx.title)}</h1><div class="kit-notice">This page can’t be shown: ${escapeHtml(why)}</div></main></body></html>`
}

/** The page of a typed artifact (and of `markdown` and CSV `file` entries): the kit, the data, no inline script. */
export function renderTemplatePage(kind: ArtifactKind, source: string, ctx: RenderContext): string {
  try {
    switch (kind) {
      case 'doc':
      case 'markdown':
        return renderDoc(source, ctx)
      case 'data':
        return renderData(source, ctx)
      case 'sheet':
        return renderSheet(JSON.parse(source) as Sheet, ctx)
      case 'slides':
        return renderSlides(source, ctx)
      case 'form':
        return renderForm(source, ctx)
      case 'whiteboard':
        return renderWhiteboard(source, ctx)
      case 'file': {
        const ext = extOf(ctx.entryName)
        if (ext !== 'csv' && ext !== 'tsv') break
        const sheet = normalizeSheet({ content: source, fileName: ctx.entryName })
        return renderSheet(sheet, ctx, {
          table: true,
          eyebrow: ctx.entryName,
          extra: ctx.downloadHref
            ? [`<a href="${escapeHtml(ctx.downloadHref)}">Download ${escapeHtml(ctx.entryName.split('/').pop() ?? '')}</a>`]
            : [],
        })
      }
      default:
        break
    }
  } catch (e) {
    return brokenPage(ctx, e instanceof Error ? e.message : String(e))
  }
  return brokenPage(ctx, `the harness renders no page for ${kind}`)
}

/** Whether HTML is a whole document (a doctype, `<html>` or `<head>` first), not body content. */
export const isWholeDocument = (html: string) => /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype|<html[\s>]|<head[\s>])/i.test(html)

const SKELETON_STYLE =
  ':root{padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}'

/**
 * An employee's HTML page as served: body-only HTML is wrapped in the skeleton (charset, viewport-fit=cover, the kit's
 * tokens and reset, kit.js); a whole document is served as written. Either way, when it declared capabilities, the
 * runtime SDK (`_kit/sdk.js`, `window.vegan`) is added first thing in its head.
 */
export function wrapHtmlPage(html: string, ctx: { title: string; kitBase: string; capabilities?: ArtifactCapabilities }): string {
  const sdk = hasCapabilities(ctx.capabilities) ? sdkTag(ctx.kitBase) : ''
  if (isWholeDocument(html)) {
    if (!sdk) return html
    const head = /<head(?:\s[^>]*)?>/i.exec(html)
    if (head) return html.slice(0, head.index + head[0].length) + sdk + html.slice(head.index + head[0].length)
    const root = /<html(?:\s[^>]*)?>/i.exec(html)
    if (root) return html.slice(0, root.index + root[0].length) + sdk + html.slice(root.index + root[0].length)
    const doctype = /<!doctype[^>]*>/i.exec(html)
    if (doctype) return html.slice(0, doctype.index + doctype[0].length) + sdk + html.slice(doctype.index + doctype[0].length)
    return sdk + html
  }
  const k = escapeHtml(ctx.kitBase)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(ctx.title)}</title>
${sdk}<link rel="stylesheet" href="${k}kit.css"><style>${SKELETON_STYLE}</style>
<script src="${k}kit.js" defer></script>
</head>
<body>
${html}
</body></html>`
}
