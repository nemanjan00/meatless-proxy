import type { ArtifactCapabilities } from '@mp/api'
import { escapeHtml, formatDate, jsonForScript } from './text.ts'

/** Whether a page declared anything its runtime provides (then it loads the SDK). */
export const hasCapabilities = (c: ArtifactCapabilities | undefined) => !!c && Object.keys(c).length > 0

/** The SDK's script tag, first thing in a page that declared capabilities. */
export const sdkTag = (kitBase: string) => `<script src="${escapeHtml(kitBase)}sdk.js"></script>`

/** The theme toggle button (kit.js paints its icon and wires it). */
export const THEME_TOGGLE =
  '<button class="kit-theme" type="button" data-kit-theme-toggle aria-label="Toggle theme"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg></button>'

export interface ShellOptions {
  title: string
  kitBase: string
  /** `doc`, `data`, `sheet`, `slides`, `form`, `file`: what kit.js boots. */
  kind: string
  body: string
  /** The page's data for kit.js (`<script type="application/json" id="vegan-data">`). */
  data?: unknown
  capabilities?: ArtifactCapabilities | undefined
  bodyClass?: string
  description?: string | undefined
}

/**
 * A page the harness renders: the kit's stylesheet and script (from the version's own `_kit/`), the SDK first when it
 * declared capabilities, its data as inert JSON. No inline script, no inline event handlers.
 */
export function shell(o: ShellOptions): string {
  const k = escapeHtml(o.kitBase)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(o.title)}</title>${o.description ? `\n<meta name="description" content="${escapeHtml(o.description.slice(0, 300))}">` : ''}
${hasCapabilities(o.capabilities) ? `${sdkTag(o.kitBase)}\n` : ''}<link rel="stylesheet" href="${k}kit.css">
<script src="${k}kit.js" defer></script>${o.data !== undefined ? `\n<script type="application/json" id="vegan-data">${jsonForScript(o.data)}</script>` : ''}
</head>
<body data-kit="${escapeHtml(o.kind)}"${o.bodyClass ? ` class="${escapeHtml(o.bodyClass)}"` : ''}>
${o.body}
</body></html>`
}

export interface BylineParts {
  author?: string | undefined
  date?: string | undefined
  version?: number | undefined
  extra?: string[]
}

/** `Ana · 8 December 2026 · v3`, escaped. Empty when there is nothing to say. */
export function byline(b: BylineParts): string {
  const parts = [
    b.author ? `<span>${escapeHtml(b.author)}</span>` : '',
    formatDate(b.date) ? `<time datetime="${escapeHtml(b.date!)}">${escapeHtml(formatDate(b.date)!)}</time>` : '',
    b.version ? `<span>Version ${b.version}</span>` : '',
    ...(b.extra ?? []),
  ].filter(Boolean)
  return parts.length ? `<div class="kit-byline">${parts.join('')}</div>` : ''
}

/** A page header: eyebrow, title, lede, byline, and actions on the right (the theme toggle last). */
export function header(o: {
  title: string
  eyebrow?: string | undefined
  lede?: string | undefined
  byline?: string
  actions?: string
}): string {
  return `<header class="kit-header"><div class="kit-header-main">${o.eyebrow ? `<div class="kit-eyebrow">${escapeHtml(o.eyebrow)}</div>` : ''}<h1>${escapeHtml(o.title)}</h1>${o.lede ? `<p class="kit-lede">${escapeHtml(o.lede)}</p>` : ''}${o.byline ?? ''}</div><div class="kit-actions">${o.actions ?? ''}${THEME_TOGGLE}</div></header>`
}
