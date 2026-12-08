import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import {
  type Artifact,
  type ArtifactVersion,
  type Artifacts,
  artifactPath,
  extensionOf,
  renderFilePage,
  renderMarkdownPage,
  renderTablePage,
} from '@mp/artifacts'
import { errorMessage, isMpError, type Logger } from '@mp/core'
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
 * token>/`): an HTML page loads scripts, styles, images, fonts and media from there and from `cdns` only, and may fetch
 * its own files (its data) but nothing else: no network. Pages the harness renders (Markdown, tables, file pages) and
 * every other file run no script at all. Only the harness UI may frame it.
 */
export function artifactCsp(opts: {
  base: string
  cdns: string[]
  frameAncestor: string | null
  page: 'html' | 'static'
}): string {
  const fa = `frame-ancestors ${opts.frameAncestor ?? "'none'"}`
  const cdn = opts.cdns.length ? ` ${opts.cdns.join(' ')}` : ''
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
  logger: Logger
}

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/')
const fileName = (p: string) => p.split('/').pop() ?? p
const safeName = (n: string) => n.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file'

/**
 * The artifact routes of the preview listener:
 *
 * - `GET /__mp_preview/artifacts/open?token=` exchanges a token (minted by the harness for a signed-in viewer who
 *   may see the artifact) for a path, and redirects to the version's page there.
 * - `GET /__mp_preview/artifacts/v/<path token>/<file>` serves a file of that version, after checking the viewer may
 *   still see it.
 * - `GET /__mp_preview/artifacts/p/<public token>/<file>` serves the current version of an artifact an admin made
 *   public, while the deployment allows public links.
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

  async function serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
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
    if (url.searchParams.get('download') === '1')
      return send(downloadMime(file.mime), bytes, staticCsp, {
        'content-disposition': `attachment; filename="${safeName(fileName(path))}"`,
      })
    const ext = extensionOf(path)
    const isEntry = path === version.data.entry
    const title = isEntry ? version.data.title : fileName(path)
    if ((ext === 'md' || ext === 'markdown') && url.searchParams.get('raw') !== '1')
      return send('text/html; charset=utf-8', renderMarkdownPage(new TextDecoder().decode(bytes), { title }), staticCsp)
    if (isEntry && version.data.kind === 'file' && url.searchParams.get('raw') !== '1') {
      const name = fileName(path)
      const downloadHref = `${encodeURIComponent(name)}?download=1`
      if (ext === 'csv' || ext === 'tsv')
        return send(
          'text/html; charset=utf-8',
          renderTablePage(new TextDecoder().decode(bytes), { title, name, downloadHref }),
          staticCsp,
        )
      return send(
        'text/html; charset=utf-8',
        renderFilePage({
          title,
          name,
          size: file.size,
          mime: file.mime,
          downloadHref,
          ...(isImageMime(file.mime) ? { imageSrc: `${encodeURIComponent(name)}?raw=1` } : {}),
        }),
        staticCsp,
      )
    }
    const html = file.mime.startsWith('text/html')
    return send(file.mime, bytes, html ? artifactCsp({ base, cdns: deps.cdns, frameAncestor, page: 'html' }) : staticCsp)
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith(ARTIFACT_PREFIX)) return false
    // In domain mode artifacts have an origin of their own, and only there.
    if (host && splitHost(deps.hostOf(req)).name !== host) {
      plain(req, res, 404, 'not found')
      return true
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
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
        await serveFile(req, res, url, await deps.artifacts.version(a.id), base, rest)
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
      const version = await deps.artifacts.version(a.id, r.grant.version).catch(() => null)
      if (!version) {
        plain(req, res, 404, 'this version of the artifact is gone')
        return true
      }
      await serveFile(req, res, url, version, base, rest)
    } catch (e) {
      log.error('artifact request failed', { err: errorMessage(e) })
      if (!res.headersSent) plain(req, res, 500, 'internal error')
      else res.destroy()
    }
    return true
  }

  return { handle }
}
