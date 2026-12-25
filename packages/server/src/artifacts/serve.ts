import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { ArtifactRpc } from '@mp/api'
import {
  type Artifact,
  type ArtifactVersion,
  type Artifacts,
  KIT_DIR,
  artifactPath,
  extensionOf,
  kitAsset,
  renderFilePage,
  renderTablePage,
  renderTemplatePage,
  type Sheet,
  sheetCsv,
  wrapHtmlPage,
} from '@mp/artifacts'
import { escapeHtml, jsonForScript } from '@mp/artifacts'
import { errorMessage, isMpError, type Logger, type MpError } from '@mp/core'
import { downloadMime, isImageMime } from '@mp/files'
import type { Config } from '../config.ts'
import { noticeCsp, statusNotice, wantsPage } from '../http/notice-page.ts'
import type { PreviewMode } from '../previews/origins.ts'
import { previewMode, publicPreviewOrigin, splitHost } from '../previews/origins.ts'
import { type ArtifactSigner, artifactCookieName } from './tokens.ts'

/** Where artifacts live on the preview origin: under the listener's reserved prefix, never proxied to an app. */
export const ARTIFACT_PREFIX = '/__mp_preview/artifacts/'
/** Exchanges a token for a path: `GET /__mp_preview/artifacts/open?token=`. */
export const ARTIFACT_OPEN_PATH = `${ARTIFACT_PREFIX}open`
/** The DNS label of the artifacts origin in domain mode: `artifacts.<PREVIEW_DOMAIN>` (no `-<port>`, so never a preview). */
export const ARTIFACTS_LABEL = 'artifacts'
/** A version's runtime endpoint, relative to its path: the SDK's fallback when no harness viewer frames the page. */
export const ARTIFACT_RPC_PATH = '_mp/rpc'
/** The most a runtime call's body may be (a file upload, base64). */
const MAX_RPC_BODY = 15 * 1024 * 1024

/** The host artifacts are served at in domain mode, or null (port mode: the preview origin itself). */
export const artifactsHost = (mode: PreviewMode) => (mode.kind === 'domain' ? `${ARTIFACTS_LABEL}.${mode.domain}` : null)

/**
 * An artifact's own link on the artifact origin, relative to it: the artifact alone, full screen, no harness around
 * it. `/<artifact id>` on the artifacts host (domain mode), else under the reserved prefix (port mode, where the
 * origin's other paths are previews').
 */
export const standalonePath = (mode: PreviewMode, artifactId: string) =>
  mode.kind === 'domain' ? `/${artifactId}` : `${ARTIFACT_PREFIX}s/${artifactId}`

/** A public link's path on the artifact origin (no sign-in): `/p/<secret>/` on the artifacts host, else prefixed. */
export const publicPath = (mode: PreviewMode, token: string) =>
  mode.kind === 'domain' ? `/p/${token}/` : `${ARTIFACT_PREFIX}p/${token}/`

/**
 * The artifact origin as a link for anyone (no request to take the host from): `artifacts.<PREVIEW_DOMAIN>`, else the
 * preview port of `PREVIEW_PUBLIC_URL` or `PUBLIC_URL`. Null when nothing says where.
 */
export function artifactsOriginOf(
  config: Pick<Config, 'PREVIEW_DOMAIN' | 'PREVIEW_PORT' | 'PUBLIC_URL'> & { PREVIEW_PUBLIC_URL?: string | undefined },
): string | null {
  const mode = previewMode(config)
  if (mode.kind === 'domain') return `${mode.scheme}://${ARTIFACTS_LABEL}.${mode.domain}`
  return publicPreviewOrigin(config, { envId: '', port: 0 })
}

/** The artifact origin's links, for the artifacts service (tool results, lists). */
export function artifactOriginLinks(config: Parameters<typeof artifactsOriginOf>[0]) {
  const o = artifactsOriginOf(config)
  if (!o) return undefined
  const mode = previewMode(config)
  return {
    standalone: (id: string) => `${o}${standalonePath(mode, id)}`,
    public: (token: string) => `${o}${publicPath(mode, token)}`,
  }
}

/**
 * The `sandbox` an artifact page gets, from its CSP (so it holds when it's opened in a tab of its own, too) and the
 * UI's frame: scripts, links that open in a new tab, downloads and dialogs. Never `allow-same-origin`: the page runs
 * as an opaque origin, with no cookies or storage of the artifact origin. Never forms or top navigation.
 */
export const ARTIFACT_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals'

/**
 * The CSP of an artifact response (docs/spec.md#artifacts). `base` is the version's own path (`<origin>/…/v/<path
 * token>/`):
 *
 * - `html`: the employee's page loads scripts, styles, images, fonts and media from there (the design kit at
 *   `_kit/` included) and from `cdns` only, and may fetch its own files and its runtime endpoint but nothing else.
 * - `template`: the pages the harness renders (types, Markdown, tables, file pages) run only the kit's scripts
 *   (`<base>_kit/`): nothing of the content is ever a script, and no inline script runs.
 * - `static`: every other file, no script at all.
 *
 * Only the harness UI may frame it.
 */
export function artifactCsp(opts: {
  base: string
  cdns: string[]
  frameAncestor: string | null
  page: 'html' | 'template' | 'static'
}): string {
  const fa = `frame-ancestors ${opts.frameAncestor ?? "'none'"}`
  const cdn = opts.cdns.length ? ` ${opts.cdns.join(' ')}` : ''
  const kit = `${opts.base}${KIT_DIR}/`
  if (opts.page === 'static')
    return [
      "default-src 'none'",
      `img-src ${opts.base} data:`,
      `media-src ${opts.base}`,
      "style-src 'unsafe-inline'",
      "form-action 'none'",
      "base-uri 'none'",
      fa,
      'sandbox allow-popups allow-popups-to-escape-sandbox allow-downloads',
    ].join('; ')
  if (opts.page === 'template')
    return [
      "default-src 'none'",
      `script-src ${kit} 'wasm-unsafe-eval'`,
      `style-src ${kit} 'unsafe-inline'`,
      `img-src ${opts.base} data: blob:`,
      `font-src ${kit} data:`,
      `media-src ${opts.base} data: blob:`,
      `connect-src ${opts.base}`,
      'worker-src blob:',
      "frame-src 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      fa,
      `sandbox ${ARTIFACT_SANDBOX}`,
    ].join('; ')
  return [
    "default-src 'none'",
    `script-src ${opts.base} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'${cdn}`,
    `style-src ${opts.base} 'unsafe-inline'${cdn}`,
    `img-src ${opts.base} data: blob:${cdn}`,
    `font-src ${opts.base} data:${cdn}`,
    `media-src ${opts.base} data: blob:`,
    `connect-src ${opts.base}`,
    'worker-src blob:',
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    fa,
    `sandbox ${ARTIFACT_SANDBOX}`,
  ].join('; ')
}

/**
 * Who a runtime call on the artifact origin comes from: the viewer of a signed path (`bound` when the browser holds
 * the artifact's cookie: only then may it write), someone with a public link, or the harness's own thumbnail capture
 * (reads only).
 */
export type OriginCaller =
  | { kind: 'viewer'; contactId: string; bound: boolean }
  | { kind: 'public'; id: string }
  | { kind: 'thumbnail' }

/**
 * Whether a request is a top-level page load: `Sec-Fetch-Dest: document`, or no fetch metadata at all (a client that
 * doesn't say is treated as a tab). The harness's frame loads with `iframe`; a page's own files with their own kinds.
 */
export const isNavigation = (req: IncomingMessage) => {
  const d = req.headers['sec-fetch-dest']
  return d === undefined || d === 'document'
}

/** The cookies of a request. */
export function cookiesOf(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i < 1) continue
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

export interface ArtifactServeDeps {
  artifacts: Artifacts
  signer: ArtifactSigner
  mode: PreviewMode
  /** `ARTIFACT_CDNS`. */
  cdns: string[]
  /** The harness UI's origin, the only one that may frame an artifact. */
  harnessOrigin: (host: string) => string | null
  /** The host the request was made to (`x-forwarded-host` with TRUST_PROXY). */
  hostOf: (req: IncomingMessage) => string
  /** Whether the request came over https. */
  secure: (req: IncomingMessage) => boolean
  /** Whether this signed-in viewer may open the artifact now (and may sign in at all). */
  mayView: (artifact: Artifact, contactId: string) => Promise<boolean>
  /** A runtime call of a page opened on the artifact origin (`<version path>/_mp/rpc`). */
  rpc?: (artifact: Artifact, caller: OriginCaller, call: ArtifactRpc) => Promise<unknown>
  /** The employee's name, for a page's byline. */
  authorName?: (employeeId: string) => Promise<string | undefined>
  /** `TLDRAW_LICENSE_KEY`, for whiteboards' pages. */
  boardLicenseKey?: string
  /** Someone opened a public link's page (its view count). */
  onPublicView?: (artifact: Artifact) => void
  /** The client's address (for public callers' rate limits), `x-forwarded-for` with TRUST_PROXY. */
  clientAddress?: (req: IncomingMessage) => string
  logger: Logger
}

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/')
const fileName = (p: string) => p.split('/').pop() ?? p
const safeName = (n: string) => n.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file'
/** The kit's URL relative to a file at `path` of the version: `_kit/`, `../_kit/`, … */
const kitBaseFor = (path: string) => `${'../'.repeat(path.split('/').length - 1)}${KIT_DIR}/`

/** The kinds the harness renders a page for from their entry file. */
const TEMPLATE_KINDS = new Set(['data', 'doc', 'sheet', 'slides', 'form', 'whiteboard'])

const STATUS: Record<string, number> = {
  validation: 422,
  bad_request: 400,
  denied: 403,
  not_found: 404,
  conflict: 409,
  limit: 429,
  unavailable: 503,
}

/**
 * The artifact routes of the preview listener:
 *
 * - `GET /__mp_preview/artifacts/open?token=` exchanges a token (minted by the harness for a signed-in viewer who
 *   may see the artifact) for a path, and redirects to the version's page there.
 * - `GET /__mp_preview/artifacts/v/<path token>/<file>` serves a file of that version, after checking the viewer may
 *   still see it. `<file>` under `_kit/` is the design kit; `POST …/_mp/rpc` is the page's runtime as that viewer.
 * - `GET /__mp_preview/artifacts/p/<public token>/<file>` serves the current version of an artifact an admin made
 *   public, while the deployment allows public links (its runtime takes only what a collection opens to the public).
 * - `GET /__mp_preview/artifacts/t/<thumbnail token>/<file>` serves a version to the harness's own thumbnail capture
 *   (src/thumbnails), while that capture runs; its runtime only reads.
 *
 * A path opened as a page (not in the harness's frame) needs the artifact's browser cookie, set when the harness
 * hands the artifact to a tab; so do a standalone page's writes. Returns false for paths that aren't artifacts'.
 */
export function createArtifactHandler(deps: ArtifactServeDeps) {
  const log = deps.logger
  const host = artifactsHost(deps.mode)

  const origin = (req: IncomingMessage) => `${deps.secure(req) ? 'https' : 'http'}://${deps.hostOf(req)}`

  const baseHeaders = (req: IncomingMessage): OutgoingHttpHeaders => ({
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'content-security-policy': `default-src 'none'; frame-ancestors ${deps.harnessOrigin(deps.hostOf(req)) ?? "'none'"}; sandbox`,
    'cache-control': 'no-store',
  })

  /** A refusal: a line of text, or for a browser's page load a notice page (src/http/notice-page.ts). */
  const plain = (req: IncomingMessage, res: ServerResponse, status: number, message: string) => {
    if (!wantsPage(req.headers, req.method)) {
      res.writeHead(status, { ...baseHeaders(req), 'content-type': 'text/plain; charset=utf-8' })
      return res.end(req.method === 'HEAD' ? undefined : `${message}\n`)
    }
    const harness = deps.harnessOrigin(deps.hostOf(req))
    res.writeHead(status, {
      ...baseHeaders(req),
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': noticeCsp({ frameAncestors: harness ?? "'none'" }),
    })
    res.end(
      req.method === 'HEAD'
        ? undefined
        : statusNotice(status, message, harness ? { actions: [{ label: 'Open vegan', href: `${harness}/artifacts` }] } : {}),
    )
  }

  const redirect = (req: IncomingMessage, res: ServerResponse, location: string, extra: OutgoingHttpHeaders = {}) => {
    res.writeHead(302, { ...baseHeaders(req), location, ...extra })
    res.end()
  }

  // ── The browser binding (docs/spec.md#artifacts) ─────────────────────────

  /**
   * The artifact's cookie for this viewer, when the browser has a valid one (and of this binding, when the path has
   * one): the binding of a page opened in a tab of its own. Returns the cookie's binding, or null.
   */
  const boundBy = (req: IncomingMessage, artifactId: string, contactId: string, binding?: string): string | null => {
    const jar = cookiesOf(req)
    for (const name of [artifactCookieName(artifactId), `${artifactCookieName(artifactId)}_x`]) {
      const v = jar[name]
      if (!v) continue
      const r = deps.signer.checkCookie(decodeURIComponent(v))
      if (!r.ok || r.grant.artifactId !== artifactId || r.grant.contactId !== contactId) continue
      if (binding && r.grant.binding !== binding) continue
      return r.grant.binding!
    }
    return null
  }

  /**
   * Set-Cookie for a viewer's browser binding: `SameSite=Lax` for page loads, and over https a `SameSite=None` twin,
   * which the page's own runtime calls carry (a sandboxed page is an opaque origin: its requests are cross-site).
   */
  const bindCookies = (req: IncomingMessage, artifactId: string, contactId: string, binding: string): string[] => {
    const { value, maxAgeS } = deps.signer.cookie({ artifactId, contactId, binding })
    const name = artifactCookieName(artifactId)
    const secure = deps.secure(req)
    const base = `${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeS}; HttpOnly`
    return [
      `${name}=${base}; SameSite=Lax${secure ? '; Secure' : ''}`,
      ...(secure ? [`${name}_x=${base}; SameSite=None; Secure`] : []),
    ]
  }

  /** Where a tab without the cookie goes: the harness's hand-off, which signs in, checks access and binds anew. */
  const handoff = (req: IncomingMessage, artifactId: string, version?: number) => {
    const h = deps.harnessOrigin(deps.hostOf(req))
    return h ? `${h}/a/${encodeURIComponent(artifactId)}?open=1${version ? `&v=${version}` : ''}` : null
  }

  async function exchange(req: IncomingMessage, res: ServerResponse, url: URL) {
    const token = url.searchParams.get('token') ?? ''
    const r = deps.signer.checkToken(token)
    if (!r.ok) {
      const why = r.reason === 'expired' ? 'has expired' : r.reason === 'used' ? 'was already used' : 'is not valid'
      return plain(req, res, 401, `this artifact link ${why}: open the artifact again from the harness`)
    }
    const a = await deps.artifacts.get(r.grant.artifactId)
    if (!a || !(await deps.mayView(a, r.grant.contactId)))
      return plain(req, res, 404, 'this artifact is gone, or not shared with you')
    if (!deps.signer.redeemToken(token).ok) return plain(req, res, 401, 'this artifact link was already used')
    const version = await deps.artifacts.version(a.id, r.grant.version).catch(() => null)
    if (!version) return plain(req, res, 404, 'this version of the artifact is gone')
    // Opened in a tab (the hand-off, a download): the browser gets the artifact's cookie, and the path its binding. In
    // the harness's frame, the path alone.
    const nav = isNavigation(req)
    const binding = nav ? r.grant.nonce : undefined
    const cookies = binding ? { 'set-cookie': bindCookies(req, a.id, r.grant.contactId, binding) } : {}
    // A tab lands on the artifact's own link, which frames the page itself.
    if (nav && !r.grant.download) return redirect(req, res, standaloneHref(a, version.data.version), cookies)
    const path = deps.signer.path({
      artifactId: a.id,
      version: version.data.version,
      contactId: r.grant.contactId,
      ...(binding ? { binding } : {}),
    })
    redirect(
      req,
      res,
      `${ARTIFACT_PREFIX}v/${path}/${encodePath(version.data.entry)}${r.grant.download ? '?download=1' : ''}`,
      cookies,
    )
  }

  /** The artifact's own link (a version other than the current one pinned with `?v=`). */
  const standaloneHref = (a: Artifact, version?: number) =>
    `${standalonePath(deps.mode, a.id)}${version && version !== a.data.version ? `?v=${version}` : ''}`

  /** The viewer this browser was handed the artifact to (its cookie), or null. */
  const cookieViewer = (req: IncomingMessage, artifactId: string): { contactId: string; binding: string } | null => {
    const jar = cookiesOf(req)
    for (const name of [artifactCookieName(artifactId), `${artifactCookieName(artifactId)}_x`]) {
      const v = jar[name]
      if (!v) continue
      const r = deps.signer.checkCookie(decodeURIComponent(v))
      if (r.ok && r.grant.artifactId === artifactId) return { contactId: r.grant.contactId, binding: r.grant.binding! }
    }
    return null
  }

  /** A fresh path to frame a version in, for this browser's viewer and binding. */
  const frameFor = (a: Artifact, version: ArtifactVersion, who: { contactId: string; binding: string }) => {
    const path = deps.signer.path({
      artifactId: a.id,
      version: version.data.version,
      contactId: who.contactId,
      binding: who.binding,
    })
    const r = deps.signer.checkPath(path)
    return {
      src: `${ARTIFACT_PREFIX}v/${path}/${encodePath(version.data.entry)}`,
      expiresAt: new Date(r.ok ? r.grant.expiresAt : Date.now()).toISOString(),
    }
  }

  /**
   * The artifact's own link: `GET` (a page load) shows it alone, full screen, framed by the host page (`_kit/host.js`)
   * for the viewer this browser was handed it to; without the cookie it goes through the harness's hand-off, which
   * comes back here. `_mp/rpc` is the frame's runtime and `_mp/frame` a fresh path, both by the cookie.
   */
  async function standalone(req: IncomingMessage, res: ServerResponse, url: URL, id: string, prefix: string, sub?: string) {
    if (sub === '_mp/host.js') return void serveKitFile(req, res, 'host.js')
    const a = await deps.artifacts.get(id)
    if (!a) return plain(req, res, 404, 'there is no such artifact')
    const who = cookieViewer(req, a.id)
    const allowed = !!who && (await deps.mayView(a, who.contactId))
    const v = Number(url.searchParams.get('v'))
    const pinned = Number.isInteger(v) && v > 0 ? v : undefined
    if (sub === undefined || sub === '') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return plain(req, res, 405, 'method not allowed')
      if (!isNavigation(req)) return plain(req, res, 404, 'not found')
      if (!allowed) {
        const to = handoff(req, a.id, pinned)
        return to ? redirect(req, res, to) : plain(req, res, 401, 'open this artifact from the harness')
      }
      const version = await deps.artifacts.version(a.id, pinned).catch(() => null)
      if (!version) return plain(req, res, 404, 'this version of the artifact is gone')
      const frame = frameFor(a, version, who!)
      const self = `${origin(req)}${prefix}`
      const cfg = {
        src: frame.src,
        expiresAt: frame.expiresAt,
        rpc: `${prefix}/_mp/rpc`,
        frame: `${prefix}/_mp/frame${pinned ? `?v=${pinned}` : ''}`,
      }
      const title = escapeHtml(version.data.title)
      const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<style>html,body{margin:0;height:100%;background:#fff}@media (prefers-color-scheme:dark){html,body{background:#08090a}}iframe{position:fixed;inset:0;width:100%;height:100%;border:0;display:block}</style>
<script type="application/json" id="vegan-host">${jsonForScript(cfg)}</script>
<script src="${escapeHtml(prefix)}/_mp/host.js" defer></script>
</head><body><iframe title="${title}" src="${escapeHtml(frame.src)}" sandbox="${ARTIFACT_SANDBOX}" allow="fullscreen; clipboard-write" referrerpolicy="no-referrer"></iframe></body></html>`
      const buf = Buffer.from(body)
      res.writeHead(200, {
        ...baseHeaders(req),
        'content-type': 'text/html; charset=utf-8',
        'content-length': buf.length,
        'content-security-policy': [
          "default-src 'none'",
          `script-src ${self}/_mp/host.js`,
          "style-src 'unsafe-inline'",
          `frame-src ${origin(req)}${ARTIFACT_PREFIX}v/`,
          `connect-src ${self}/_mp/`,
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
        ].join('; '),
        'set-cookie': bindCookies(req, a.id, who!.contactId, who!.binding),
      })
      res.end(req.method === 'HEAD' ? undefined : buf)
      return
    }
    if (!allowed) return json(req, res, 403, { error: { code: 'denied', message: 'open this artifact from vegan' } })
    if (sub === '_mp/frame') {
      if (req.method !== 'GET') return plain(req, res, 405, 'method not allowed')
      const version = await deps.artifacts.version(a.id, pinned).catch(() => null)
      if (!version) return json(req, res, 404, { error: { code: 'not_found', message: 'this version of the artifact is gone' } })
      return json(req, res, 200, frameFor(a, version, who!))
    }
    if (sub === ARTIFACT_RPC_PATH) {
      if (req.method !== 'POST') return plain(req, res, 405, 'method not allowed')
      return runtimeCall(req, res, a, { kind: 'viewer', contactId: who!.contactId, bound: true })
    }
    return plain(req, res, 404, 'not found')
  }

  /** A file of the design kit, the same under every version's path. */
  function serveKit(req: IncomingMessage, res: ServerResponse, rest: string): boolean {
    return serveKitFile(req, res, rest.slice(KIT_DIR.length + 1))
  }

  /** The kit's text files, gzipped, by name (they never change while the server runs). */
  const gzipped = new Map<string, Buffer>()

  function serveKitFile(req: IncomingMessage, res: ServerResponse, name: string): boolean {
    const asset = name && !name.includes('..') ? kitAsset(name) : null
    if (!asset) {
      plain(req, res, 404, `${KIT_DIR}/${name} is not part of the design kit`)
      return true
    }
    // Text compresses well (univer.js is 7 MB, 1.7 MB gzipped): gzip once per file, when the browser takes it.
    const zip = /^(text\/|application\/json|image\/svg)/.test(asset.mime) && asset.bytes.length > 1024
    const gz = zip && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
    let buf = Buffer.from(asset.bytes.buffer, asset.bytes.byteOffset, asset.bytes.byteLength)
    if (gz) {
      let z = gzipped.get(name)
      if (!z) {
        z = gzipSync(buf, { level: 9 })
        gzipped.set(name, z)
      }
      buf = z
    }
    res.writeHead(200, {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-type': asset.mime,
      'content-length': buf.length,
      ...(gz ? { 'content-encoding': 'gzip' } : {}),
      ...(zip ? { vary: 'accept-encoding' } : {}),
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=3600',
      // Fonts and module scripts are fetched in CORS mode by an opaque origin (`null`).
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
    })
    res.end(req.method === 'HEAD' ? undefined : buf)
    return true
  }

  async function serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    a: Artifact,
    version: ArtifactVersion,
    base: string,
    rest: string,
    setCookie?: string[],
  ) {
    if (rest === '') return redirect(req, res, `${new URL(base).pathname}${encodePath(version.data.entry)}`)
    let path: string
    try {
      path = artifactPath(rest.split('/').map(decodeURIComponent).join('/'))
    } catch {
      return plain(req, res, 400, 'not a file of this artifact')
    }
    if (path === KIT_DIR || path.startsWith(`${KIT_DIR}/`)) return void serveKit(req, res, path)
    let got: Awaited<ReturnType<Artifacts['readFile']>>
    try {
      got = await deps.artifacts.readFile(version, path)
    } catch (e) {
      if (isMpError(e, 'not_found')) return plain(req, res, 404, `${path} is not a file of this artifact`)
      throw e
    }
    const { bytes, file } = got
    // The harness frames it, and so does the artifact's own link on this origin (its host page).
    const harness = deps.harnessOrigin(deps.hostOf(req))
    const frameAncestor = [harness, origin(req)].filter(Boolean).join(' ')
    const common: OutgoingHttpHeaders = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // Versions never change, but access does: browsers may keep a file a minute, privately.
      'cache-control': 'private, max-age=60',
      // A page fetching its own data runs as an opaque origin: its requests come from `null`.
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
      ...(setCookie?.length ? { 'set-cookie': setCookie } : {}),
    }
    const send = (type: string, body: Uint8Array | string, csp: string, extra: OutgoingHttpHeaders = {}) => {
      const buf = typeof body === 'string' ? Buffer.from(body) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      res.writeHead(200, {
        ...common,
        'content-type': type,
        'content-length': buf.length,
        'content-security-policy': csp,
        ...extra,
      })
      res.end(req.method === 'HEAD' ? undefined : buf)
    }
    const staticCsp = artifactCsp({ base, cdns: [], frameAncestor, page: 'static' })
    const templateCsp = artifactCsp({ base, cdns: [], frameAncestor, page: 'template' })
    const html = (body: string) => send('text/html; charset=utf-8', body, templateCsp)
    // A sheet downloads as CSV, not as its sheet.json (what people asked for when they said "download").
    if (url.searchParams.get('download') === '1' && path === version.data.entry && version.data.kind === 'sheet') {
      const csv = sheetCsv(JSON.parse(new TextDecoder().decode(bytes)) as Sheet)
      return send('text/csv; charset=utf-8', csv, staticCsp, {
        'content-disposition': `attachment; filename="${safeName(version.data.title).trim() || 'sheet'}.csv"`,
      })
    }
    if (url.searchParams.get('download') === '1')
      return send(downloadMime(file.mime), bytes, staticCsp, {
        'content-disposition': `attachment; filename="${safeName(fileName(path))}"`,
      })
    const raw = url.searchParams.get('raw') === '1'
    const ext = extensionOf(path)
    const isEntry = path === version.data.entry
    const title = isEntry ? version.data.title : fileName(path)
    const kitBase = kitBaseFor(path)
    const capabilities = a.data.capabilities && Object.keys(a.data.capabilities).length ? a.data.capabilities : undefined
    const ctx = async () => {
      const author = await deps.authorName?.(a.data.ownerEmployeeId).catch(() => undefined)
      return {
        title,
        ...(version.data.description ? { description: version.data.description } : {}),
        ...(author ? { author } : {}),
        date: version.data.createdAt,
        version: version.data.version,
        kitBase,
        entryName: fileName(path),
        ...(capabilities ? { capabilities } : {}),
        ...(deps.boardLicenseKey && version.data.kind === 'whiteboard' ? { boardLicenseKey: deps.boardLicenseKey } : {}),
        downloadHref: `${encodeURIComponent(fileName(path))}?download=1`,
      }
    }
    const text = () => new TextDecoder().decode(bytes)
    if (!raw && isEntry && TEMPLATE_KINDS.has(version.data.kind))
      return html(renderTemplatePage(version.data.kind, text(), await ctx()))
    if (!raw && (ext === 'md' || ext === 'markdown')) return html(renderTemplatePage('markdown', text(), await ctx()))
    if (!raw && isEntry && version.data.kind === 'file') {
      const name = fileName(path)
      const downloadHref = `${encodeURIComponent(name)}?download=1`
      if (ext === 'csv' || ext === 'tsv') return html(renderTablePage(text(), { title, name, downloadHref, kitBase }))
      return html(
        renderFilePage({
          title,
          name,
          size: file.size,
          mime: file.mime,
          downloadHref,
          kitBase,
          ...(isImageMime(file.mime) ? { imageSrc: `${encodeURIComponent(name)}?raw=1` } : {}),
        }),
      )
    }
    if (file.mime.startsWith('text/html')) {
      // The employee's page: body-only HTML gets the skeleton, and a page that declared capabilities the SDK.
      const page = raw ? text() : wrapHtmlPage(text(), { title, kitBase, ...(capabilities ? { capabilities } : {}) })
      return send(file.mime, page, artifactCsp({ base, cdns: deps.cdns, frameAncestor, page: 'html' }))
    }
    return send(file.mime, bytes, staticCsp)
  }

  // ── The runtime on the artifact origin ───────────────────────────────────

  const json = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown) => {
    const buf = Buffer.from(JSON.stringify(body))
    const origin = req.headers.origin
    res.writeHead(status, {
      ...baseHeaders(req),
      'content-type': 'application/json; charset=utf-8',
      'content-length': buf.length,
      // The page is an opaque origin: its requests come from `null`. They carry the artifact's cookie (the browser
      // binding a write needs), so the origin is named rather than `*`.
      ...(origin
        ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'origin' }
        : {
            'access-control-allow-origin': '*',
          }),
    })
    res.end(buf)
  }

  async function readBody(req: IncomingMessage): Promise<string | null> {
    const chunks: Buffer[] = []
    let n = 0
    for await (const c of req) {
      n += (c as Buffer).length
      if (n > MAX_RPC_BODY) return null
      chunks.push(c as Buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async function runtimeCall(req: IncomingMessage, res: ServerResponse, a: Artifact, caller: OriginCaller) {
    if (!deps.rpc) return json(req, res, 404, { error: { code: 'not_found', message: 'no runtime here' } })
    const text = await readBody(req)
    if (text === null) return json(req, res, 413, { error: { code: 'limit', message: 'the call is too big' } })
    let body: { op?: unknown; args?: unknown }
    try {
      body = JSON.parse(text)
    } catch {
      return json(req, res, 400, { error: { code: 'validation', message: 'the body is JSON: { op, args }' } })
    }
    if (!body || typeof body !== 'object' || typeof body.op !== 'string')
      return json(req, res, 400, { error: { code: 'validation', message: 'the body is JSON: { op, args }' } })
    try {
      const result = await deps.rpc(a, caller, { op: body.op, args: body.args ?? {} } as ArtifactRpc)
      return json(req, res, 200, { result: result ?? null })
    } catch (e) {
      const code = (e as MpError).code
      const status = typeof code === 'string' ? (STATUS[code] ?? 500) : 500
      if (status === 500) log.error('artifact runtime call failed', { artifactId: a.id, err: errorMessage(e) })
      return json(req, res, status, {
        error: { code: status === 500 ? 'internal' : code, message: status === 500 ? 'internal error' : errorMessage(e) },
      })
    }
  }

  const preflight = (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(204, {
      'referrer-policy': 'no-referrer',
      'access-control-allow-origin': req.headers.origin ?? '*',
      'access-control-allow-credentials': 'true',
      vary: 'origin',
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      'cache-control': 'no-store',
    })
    res.end()
  }

  const publicId = (req: IncomingMessage) =>
    `pub_${createHash('sha256')
      .update(deps.clientAddress?.(req) ?? req.socket.remoteAddress ?? 'unknown')
      .digest('base64url')
      .slice(0, 16)}`

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const onHost = !!host && splitHost(deps.hostOf(req)).name === host
    // The artifacts host's own links (domain mode): `/<artifact id>` and `/p/<public secret>/…`.
    let pathname = url.pathname
    let publicBase: string | null = null
    if (onHost && !pathname.startsWith(ARTIFACT_PREFIX)) {
      const pm = /^\/p\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(pathname)
      if (pm) {
        publicBase = `/p/${pm[1]}/`
        pathname = `${ARTIFACT_PREFIX}p/${pm[1]}${pm[2] ?? ''}`
      } else if (/^\/art_[0-9A-Za-z]+(?:\/.*)?$/.test(pathname)) pathname = `${ARTIFACT_PREFIX}s${pathname}`
      else {
        plain(req, res, 404, 'not found')
        return true
      }
    }
    if (!pathname.startsWith(ARTIFACT_PREFIX)) return false
    // In domain mode artifacts have an origin of their own, and only there.
    if (host && !onHost) {
      plain(req, res, 404, 'not found')
      return true
    }
    const sm = /^s\/(art_[0-9A-Za-z]+)(?:\/(.*))?$/.exec(pathname.slice(ARTIFACT_PREFIX.length))
    if (sm) {
      try {
        await standalone(req, res, url, sm[1]!, standalonePath(deps.mode, sm[1]!), sm[2])
      } catch (e) {
        log.error('artifact request failed', { err: errorMessage(e) })
        if (!res.headersSent) plain(req, res, 500, 'internal error')
      }
      return true
    }
    const isRpc = url.pathname.endsWith(`/${ARTIFACT_RPC_PATH}`)
    if (isRpc && req.method === 'OPTIONS') {
      preflight(req, res)
      return true
    }
    if (isRpc ? req.method !== 'POST' : req.method !== 'GET' && req.method !== 'HEAD') {
      plain(req, res, 405, 'method not allowed')
      return true
    }
    try {
      if (url.pathname === ARTIFACT_OPEN_PATH) {
        await exchange(req, res, url)
        return true
      }
      const m = /^(v|p|t)\/([A-Za-z0-9_.-]+)(?:\/(.*))?$/.exec(pathname.slice(ARTIFACT_PREFIX.length))
      if (!m) {
        plain(req, res, 404, 'not found')
        return true
      }
      const [, kind, token, rest] = m
      if (rest === undefined) {
        redirect(req, res, `${url.pathname}/`)
        return true
      }
      const base = `${origin(req)}${publicBase ?? `${ARTIFACT_PREFIX}${kind}/${token}/`}`
      if (kind === 'p') {
        const a = await deps.artifacts.byPublicToken(token!)
        if (!a) {
          plain(req, res, 404, 'this link is not public, or no longer')
          return true
        }
        if (rest === ARTIFACT_RPC_PATH) await runtimeCall(req, res, a, { kind: 'public', id: publicId(req) })
        else if (isRpc) plain(req, res, 404, 'not found')
        else {
          const version = await deps.artifacts.version(a.id)
          if (isNavigation(req) && rest === version.data.entry) deps.onPublicView?.(a)
          await serveFile(req, res, url, a, version, base, rest)
        }
        return true
      }
      if (kind === 't') {
        // The harness's thumbnail capture (a headless browser it runs): no viewer, no cookie, no hand-off; reads only.
        const r = deps.signer.checkThumbnailPath(token!)
        const a = r.ok ? await deps.artifacts.get(r.grant.artifactId) : null
        if (!r.ok || !a) {
          plain(req, res, 404, 'not found')
          return true
        }
        if (rest === ARTIFACT_RPC_PATH) await runtimeCall(req, res, a, { kind: 'thumbnail' })
        else if (isRpc) plain(req, res, 404, 'not found')
        else {
          const version = await deps.artifacts.version(a.id, r.grant.version).catch(() => null)
          if (!version) plain(req, res, 404, 'this version of the artifact is gone')
          else await serveFile(req, res, url, a, version, base, rest)
        }
        return true
      }
      const r = deps.signer.checkPath(token!, { allowExpired: true })
      const grant = r.grant
      if (!grant) {
        plain(req, res, 401, 'not a valid artifact link')
        return true
      }
      const a = await deps.artifacts.get(grant.artifactId)
      if (!a || !(await deps.mayView(a, grant.contactId))) {
        plain(req, res, 404, 'this artifact is gone, or not shared with you')
        return true
      }
      // A page load in a tab needs this browser's cookie: a link copied out of the harness, or into another browser,
      // goes back to the harness, which signs in, checks access and binds that browser instead.
      const nav = isNavigation(req) && !isRpc
      const bound = boundBy(req, a.id, grant.contactId, grant.binding)
      if (nav && !bound) {
        const to = handoff(req, a.id, grant.version)
        if (to) redirect(req, res, to)
        else plain(req, res, 401, 'open this artifact from the harness')
        return true
      }
      // A tab with the cookie opens on the artifact's own link (a download is served as one).
      if (nav && (!r.ok || url.searchParams.get('download') !== '1')) {
        redirect(req, res, standaloneHref(a, grant.version))
        return true
      }
      if (!r.ok) {
        plain(req, res, 401, 'this artifact link has expired: open it again from the harness')
        return true
      }
      if (rest === ARTIFACT_RPC_PATH) {
        await runtimeCall(req, res, a, { kind: 'viewer', contactId: grant.contactId, bound: !!bound })
        return true
      }
      if (isRpc) {
        plain(req, res, 404, 'not found')
        return true
      }
      const version = await deps.artifacts.version(a.id, grant.version).catch(() => null)
      if (!version) {
        plain(req, res, 404, 'this version of the artifact is gone')
        return true
      }
      await serveFile(
        req,
        res,
        url,
        a,
        version,
        base,
        rest,
        nav && bound ? bindCookies(req, a.id, grant.contactId, bound) : undefined,
      )
    } catch (e) {
      log.error('artifact request failed', { err: errorMessage(e) })
      if (!res.headersSent) plain(req, res, 500, 'internal error')
      else res.destroy()
    }
    return true
  }

  return { handle }
}
