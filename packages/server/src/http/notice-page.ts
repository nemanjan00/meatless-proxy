import { createHash } from 'node:crypto'

/**
 * The small pages the server renders itself, outside the web UI: notices on the preview, artifact and apps origins
 * (private, expired, not found), the apps' "Starting…" page, and the harness's own few (an app that can't connect).
 * They can't load the UI's stylesheet (another origin, a strict CSP), so they share this one: a centred card like
 * the sign-in page, the leaf mark, the system font stack, light and dark from `prefers-color-scheme`, no requests.
 *
 * The stylesheet is constant, so a CSP allows it by hash (`NOTICE_STYLE_SRC`); `noticeCsp` builds the whole policy.
 */

export type NoticeTone = 'info' | 'warning' | 'error' | 'success' | 'progress'

export interface NoticeAction {
  label: string
  /** A relative path or an http(s) URL; anything else (`javascript:` …) is dropped. */
  href: string
  /** The filled button. The first action is primary when none says so. */
  primary?: boolean
}

export interface NoticeOptions {
  /** The heading, and the document's title. Plain text. */
  title: string
  /** What happened and what to do next: plain text, one paragraph per string. */
  body?: string | string[]
  actions?: NoticeAction[]
  /** The mark above the heading. Default `info`. */
  tone?: NoticeTone
  /** A quiet line under the actions, e.g. who to ask. Plain text. */
  footnote?: string
  /** A script for the page (the "Starting…" page polls), allowed by this nonce in the page's CSP. */
  script?: { nonce: string; code: string }
  /** The product name next to the mark. Default `vegan`. */
  brand?: string
  /** Gives the body paragraph this id, for a script to update. */
  bodyId?: string
}

export const escapeHtml = (t: string) =>
  t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

/** A link target a notice may carry: a path on this origin or an http(s) URL. */
export function safeHref(href: string): string | null {
  const h = href.trim()
  if (!h) return null
  if (h.startsWith('/') && !h.startsWith('//')) return h
  if (h.startsWith('?') || h.startsWith('#')) return h
  try {
    const u = new URL(h)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

/** The stylebook's tokens (docs/stylebook.md), light first, dark from the system setting. */
export const NOTICE_STYLE = `:root{color-scheme:light dark;--bg:#f8f8fe;--card:#fff;--fg:#23253a;--fg2:#363958;--fg3:#6b6d94;--fg4:#8a8cb0;--border:#e5e5f3;--border2:#d6d7ec;--btn:#f5f5fd;--btn-h:#ebebf8;--brand:#5b57ee;--brand-h:#6e6af2;--ring:#6e6af2;--shadow:0 3px 12px #00000017;--info:#5b57ee;--warning:#c35a00;--error:#d23b3b;--success:#1f8a3a;--progress:#a87f00}
@media (prefers-color-scheme:dark){:root{--bg:#0b0c20;--card:#11132e;--fg:#f4f4ff;--fg2:#cfd1f0;--fg3:#9b9ecb;--fg4:#6f72a8;--border:#23264f;--border2:#2f3266;--btn:#191b40;--btn-h:#1f2250;--shadow:0 4px 24px #03061840;--info:#8c88ff;--warning:#fc7840;--error:#eb5757;--success:#3ddc97;--progress:#f0bf00}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{min-height:100vh;min-height:100svh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Inter Variable",Inter,"Helvetica Neue",Arial,sans-serif;letter-spacing:-.013em;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:12px;box-shadow:var(--shadow);padding:24px}
.brand{display:flex;align-items:center;gap:8px;margin-bottom:24px;color:var(--fg2);font-size:13px;font-weight:500}
.brand svg{width:24px;height:24px;border-radius:6px;flex:none}
.mark{width:32px;height:32px;border-radius:999px;display:flex;align-items:center;justify-content:center;margin-bottom:14px;color:var(--tone);background:color-mix(in srgb,var(--tone) 14%,transparent)}
.mark svg{width:16px;height:16px}
.t-info{--tone:var(--info)}.t-warning{--tone:var(--warning)}.t-error{--tone:var(--error)}.t-success{--tone:var(--success)}.t-progress{--tone:var(--progress)}
.t-progress svg{animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.t-progress svg{animation:none}}
h1{margin:0;font-size:20px;line-height:1.33;font-weight:600;letter-spacing:-.012em;color:var(--fg);overflow-wrap:anywhere}
p{margin:8px 0 0;color:var(--fg3);overflow-wrap:anywhere}
.actions{display:flex;flex-direction:column;gap:8px;margin-top:20px}
a.btn{display:flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:6px;border:1px solid var(--border2);background:var(--btn);color:var(--fg);font-size:13px;font-weight:500;text-decoration:none;transition:background .1s}
a.btn:hover{background:var(--btn-h)}
a.btn.primary{background:var(--brand);border-color:var(--brand);color:#fff}
a.btn.primary:hover{background:var(--brand-h)}
a.btn:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.foot{margin-top:20px;padding-top:16px;border-top:1px solid var(--border);font-size:12px;color:var(--fg4)}`

/** The CSP source that allows `NOTICE_STYLE` and nothing else. */
export const NOTICE_STYLE_SRC = `'sha256-${createHash('sha256').update(NOTICE_STYLE).digest('base64')}'`

/**
 * The policy for a notice page: nothing loads, the stylesheet by its hash, a script only by its nonce (and then
 * fetches to this origin), framed by `frameAncestors` (default nobody).
 */
export function noticeCsp(opts: { scriptNonce?: string; frameAncestors?: string } = {}): string {
  return [
    "default-src 'none'",
    `style-src ${NOTICE_STYLE_SRC}`,
    ...(opts.scriptNonce ? [`script-src 'nonce-${opts.scriptNonce}'`, "connect-src 'self'"] : []),
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${opts.frameAncestors ?? "'none'"}`,
  ].join('; ')
}

/** The leaf: the product's mark (packages/web/public/favicon.svg). */
const LEAF = `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#5b57ee"/><path d="M9 23C9 14 15 8.5 24 8.5C24 17.5 18.5 23 9 23Z" fill="#fff"/><path d="M9 23L18 14" fill="none" stroke="#5e6ad2" stroke-width="1.8" stroke-linecap="round"/></svg>`

/** Lucide's icons (ISC), one per tone, 1.5 px strokes like the UI's. */
const ICON_PATHS: Record<NoticeTone, string> = {
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  warning:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  error: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  success: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  progress: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
}
const icon = (tone: NoticeTone) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[tone]}</svg>`

const TONES = new Set<NoticeTone>(['info', 'warning', 'error', 'success', 'progress'])

/** A whole notice page. Every text is escaped; links that aren't paths or http(s) are dropped. */
export function noticePage(o: NoticeOptions): string {
  const tone: NoticeTone = o.tone && TONES.has(o.tone) ? o.tone : 'info'
  const paras = (Array.isArray(o.body) ? o.body : o.body ? [o.body] : []).filter((p) => p.trim())
  const body = paras
    .map((p, i) => `<p${i === 0 && o.bodyId ? ` id="${escapeHtml(o.bodyId)}"` : ''}>${escapeHtml(p)}</p>`)
    .join('')
  const actions = (o.actions ?? []).flatMap((a) => {
    const href = safeHref(a.href)
    return href ? [{ ...a, href }] : []
  })
  const anyPrimary = actions.some((a) => a.primary)
  const buttons = actions
    .map(
      (a, i) =>
        `<a class="btn${a.primary || (!anyPrimary && i === 0) ? ' primary' : ''}" href="${escapeHtml(a.href)}">${escapeHtml(a.label)}</a>`,
    )
    .join('')
  const title = escapeHtml(o.title)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>${NOTICE_STYLE}</style></head><body><main role="main"><div class="brand">${LEAF}<span>${escapeHtml(o.brand ?? 'vegan')}</span></div><div class="mark t-${tone}">${icon(tone)}</div><h1>${title}</h1>${body}${buttons ? `<div class="actions">${buttons}</div>` : ''}${o.footnote ? `<div class="foot">${escapeHtml(o.footnote)}</div>` : ''}</main>${o.script ? `<script nonce="${escapeHtml(o.script.nonce)}">${o.script.code}</script>` : ''}</body></html>`
}

const STATUS_TITLES: Record<number, [string, NoticeTone]> = {
  400: ['That link doesn’t look right', 'warning'],
  401: ['Sign in to continue', 'info'],
  403: ['You don’t have access', 'warning'],
  404: ['Nothing here', 'info'],
  405: ['Not something a browser can open', 'info'],
  409: ['That didn’t work', 'warning'],
  410: ['This link has ended', 'info'],
  426: ['Not something a browser can open', 'info'],
  429: ['Too many tries', 'warning'],
  502: ['It isn’t answering', 'error'],
  503: ['Not available right now', 'warning'],
}

/** A short message (`this link expired: ask for a new one`) as a sentence: a capital first, a full stop last. */
export function sentence(message: string): string {
  const m = message.trim()
  if (!m) return m
  const first = `${m[0]!.toUpperCase()}${m.slice(1)}`
  return /[.!?…]$/.test(first) ? first : `${first}.`
}

/** A notice for an HTTP status and the line of text the server would have sent: a title and tone from the status. */
export function statusNotice(
  status: number,
  message: string,
  extra: Omit<NoticeOptions, 'title' | 'body'> & { title?: string } = {},
) {
  const [title, tone] =
    STATUS_TITLES[status] ?? (status >= 500 ? ['Something went wrong', 'error'] : ['That didn’t work', 'warning'])
  // The server's lines say "the harness"; people know it by its name.
  const brand = extra.brand ?? 'vegan'
  const body = sentence(message.replace(/\bthe harness(?: UI)?\b/g, brand))
  return noticePage({ tone, ...extra, title: extra.title ?? title, body })
}

/** Whether a request is a browser's page load, which gets a notice page rather than a line of text. */
export function wantsPage(
  headers: { accept?: string | string[]; 'sec-fetch-dest'?: string | string[] },
  method = 'GET',
): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  const dest = headers['sec-fetch-dest']
  if (dest !== undefined) return String(dest) === 'document'
  return String(headers.accept ?? '').includes('text/html')
}
