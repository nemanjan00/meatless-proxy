import { createHash } from 'node:crypto'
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
  wrapHtmlPage,
} from '@mp/artifacts'
import { errorMessage, isMpError, type Logger, type MpError } from '@mp/core'
import { downloadMime, isImageMime } from '@mp/files'
import type { PreviewMode } from '../previews/origins.ts'
import { splitHost } from '../previews/origins.ts'
import type { ArtifactSigner } from './tokens.ts'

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

/** Who a runtime call on the artifact origin comes from: the viewer of a signed path, or someone with a public link. */
export type OriginCaller = { kind: 'viewer'; contactId: string } | { kind: 'public'; id: string }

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
const TEMPLATE_KINDS = new Set(['data', 'doc', 'sheet', 'slides', 'form'])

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
 *
 * Nothing here reads or sets a cookie. Returns false for paths that aren't artifacts'.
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

  const plain = (req: IncomingMessage, res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { ...baseHeaders(req), 'content-type': 'text/plain; charset=utf-8' })
    res.end(req.method === 'HEAD' ? undefined : `${message}\n`)
  }

  const redirect = (req: IncomingMessage, res: ServerResponse, location: string) => {
    res.writeHead(302, { ...baseHeaders(req), location })
    res.end()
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
    const path = deps.signer.path({ artifactId: a.id, version: version.data.version, contactId: r.grant.contactId })
    redirect(req, res, `${ARTIFACT_PREFIX}v/${path}/${encodePath(version.data.entry)}${r.grant.download ? '?download=1' : ''}`)
  }

  /** A file of the design kit, the same under every version's path. */
  function serveKit(req: IncomingMessage, res: ServerResponse, rest: string): boolean {
    const name = rest.slice(KIT_DIR.length + 1)
    const asset = name && !name.includes('..') ? kitAsset(name) : null
    if (!asset) {
      plain(req, res, 404, `${KIT_DIR}/${name} is not part of the design kit`)
      return true
    }
    const buf = Buffer.from(asset.bytes.buffer, asset.bytes.byteOffset, asset.bytes.byteLength)
    res.writeHead(200, {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-type': asset.mime,
      'content-length': buf.length,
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
    const frameAncestor = deps.harnessOrigin(deps.hostOf(req))
    const common: OutgoingHttpHeaders = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // Versions never change, but access does: browsers may keep a file a minute, privately.
      'cache-control': 'private, max-age=60',
      // A page fetching its own data runs as an opaque origin: its requests come from `null`.
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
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
    res.writeHead(status, {
      ...baseHeaders(req),
      'content-type': 'application/json; charset=utf-8',
      'content-length': buf.length,
      // The page is an opaque origin: its requests come from `null`. Nothing here uses cookies.
      'access-control-allow-origin': '*',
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
      'access-control-allow-origin': '*',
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
    if (!url.pathname.startsWith(ARTIFACT_PREFIX)) return false
    // In domain mode artifacts have an origin of their own, and only there.
    if (host && splitHost(deps.hostOf(req)).name !== host) {
      plain(req, res, 404, 'not found')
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
      const m = /^(v|p)\/([A-Za-z0-9_.-]+)(?:\/(.*))?$/.exec(url.pathname.slice(ARTIFACT_PREFIX.length))
      if (!m) {
        plain(req, res, 404, 'not found')
        return true
      }
      const [, kind, token, rest] = m
      if (rest === undefined) {
        redirect(req, res, `${url.pathname}/`)
        return true
      }
      const base = `${origin(req)}${ARTIFACT_PREFIX}${kind}/${token}/`
      if (kind === 'p') {
        const a = await deps.artifacts.byPublicToken(token!)
        if (!a) {
          plain(req, res, 404, 'this link is not public, or no longer')
          return true
        }
        if (rest === ARTIFACT_RPC_PATH) await runtimeCall(req, res, a, { kind: 'public', id: publicId(req) })
        else if (isRpc) plain(req, res, 404, 'not found')
        else await serveFile(req, res, url, a, await deps.artifacts.version(a.id), base, rest)
        return true
      }
      const r = deps.signer.checkPath(token!)
      if (!r.ok) {
        plain(
          req,
          res,
          401,
          r.reason === 'expired' ? 'this artifact link has expired: open it again from the harness' : 'not a valid artifact link',
        )
        return true
      }
      const a = await deps.artifacts.get(r.grant.artifactId)
      if (!a || !(await deps.mayView(a, r.grant.contactId))) {
        plain(req, res, 404, 'this artifact is gone, or not shared with you')
        return true
      }
      if (rest === ARTIFACT_RPC_PATH) {
        await runtimeCall(req, res, a, { kind: 'viewer', contactId: r.grant.contactId })
        return true
      }
      if (isRpc) {
        plain(req, res, 404, 'not found')
        return true
      }
      const version = await deps.artifacts.version(a.id, r.grant.version).catch(() => null)
      if (!version) {
        plain(req, res, 404, 'this version of the artifact is gone')
        return true
      }
      await serveFile(req, res, url, a, version, base, rest)
    } catch (e) {
      log.error('artifact request failed', { err: errorMessage(e) })
      if (!res.headersSent) plain(req, res, 500, 'internal error')
      else res.destroy()
    }
    return true
  }

  return { handle }
}
