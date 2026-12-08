import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { deriveKey } from '../previews/tokens.ts'

/**
 * Artifact tokens and artifact paths (docs/spec.md#artifacts). Both are signed with HMAC-SHA256 under keys of their
 * own, derived from SECRETS_KEY like the preview keys, and scoped to one version of one artifact and one viewer.
 *
 * - A **token** lives about 5 minutes and works once: the UI mints it for the signed-in viewer, and the artifact
 *   origin exchanges it for a path.
 * - A **path** (`/__mp_preview/artifacts/v/<path token>/…`) lives 30 minutes (the harness frame re-mints it while
 *   open). It is the viewer's access to that version for the page's files: they resolve under it, so the frame's
 *   requests need no cookie (an artifact page runs as an opaque origin, CSP `sandbox`).
 * - A **browser cookie** (`mpa_<artifact id>`, HttpOnly, 8 hours, sliding) binds a top-level tab to the browser the
 *   harness handed the artifact to: opening a path as a page, or writing through a standalone page's runtime, needs
 *   it, so a copied link is no use in another browser. It names the artifact, the viewer, and the binding id that
 *   paths minted with it carry (`b`).
 *
 * - A **thumbnail path** (`/__mp_preview/artifacts/t/<token>/…`) is the harness's own capture of one version for its
 *   gallery picture (src/thumbnails): no viewer, read-only, a minute at most, and only while that one capture runs
 *   (it is revoked when the capture ends, and is never handed to a browser).
 *
 * Each uses a key of its own, so none can stand in for another.
 */

export const ARTIFACT_TOKEN_TTL_MS = 5 * 60_000
export const ARTIFACT_PATH_TTL_MS = 30 * 60_000
export const ARTIFACT_COOKIE_TTL_MS = 8 * 3600_000
/** A thumbnail capture's path: one capture (it is revoked when the capture ends), a minute at most. */
export const ARTIFACT_THUMBNAIL_TTL_MS = 60_000
/** The viewer a thumbnail path names: nobody, read-only (docs/spec.md "Page thumbnails"). */
export const THUMBNAIL_VIEWER = 'thumbnail'
/** The cookie of an artifact's browser binding (one per artifact, so tabs of different artifacts don't clash). */
export const artifactCookieName = (artifactId: string) => `mpa_${artifactId}`

export interface ArtifactScope {
  artifactId: string
  version: number
  /** The viewer's contact id. */
  contactId: string
}

export interface ArtifactGrant extends ArtifactScope {
  issuedAt: number
  expiresAt: number
  /** Tokens: makes each one single-use; and whether it opens a download. */
  nonce?: string
  download?: boolean
  /** Paths and cookies: the browser binding they belong to (a path without one was minted for a frame). */
  binding?: string
}

export type ArtifactVerify =
  | { ok: true; grant: ArtifactGrant }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' | 'used'; grant?: ArtifactGrant }

const TOKEN_PREFIX = 'mpa_'
const b64 = (s: string) => Buffer.from(s).toString('base64url')

interface Wire {
  a: string
  n: number
  c: string
  i: number
  x: number
  o?: string
  d?: 1
  b?: string
}

function sign(key: Buffer, g: ArtifactGrant): string {
  const wire: Wire = {
    a: g.artifactId,
    n: g.version,
    c: g.contactId,
    i: g.issuedAt,
    x: g.expiresAt,
    ...(g.nonce ? { o: g.nonce } : {}),
    ...(g.download ? { d: 1 as const } : {}),
    ...(g.binding ? { b: g.binding } : {}),
  }
  const body = b64(JSON.stringify(wire))
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
}

function open(key: Buffer, value: string, now: number, allowExpired = false): ArtifactVerify {
  const [body, mac, extra] = value.split('.')
  if (!body || !mac || extra !== undefined) return { ok: false, reason: 'malformed' }
  const want = createHmac('sha256', key).update(body).digest()
  const got = Buffer.from(mac, 'base64url')
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: 'signature' }
  let w: Wire
  try {
    w = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Wire
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (
    typeof w.a !== 'string' ||
    !w.a ||
    !Number.isInteger(w.n) ||
    w.n < 1 ||
    typeof w.c !== 'string' ||
    !w.c ||
    typeof w.i !== 'number' ||
    typeof w.x !== 'number'
  )
    return { ok: false, reason: 'malformed' }
  const grant: ArtifactGrant = {
    artifactId: w.a,
    version: w.n,
    contactId: w.c,
    issuedAt: w.i,
    expiresAt: w.x,
    ...(w.o ? { nonce: w.o } : {}),
    ...(w.d === 1 ? { download: true } : {}),
    ...(typeof w.b === 'string' && w.b ? { binding: w.b } : {}),
  }
  if (now >= w.x) return allowExpired ? { ok: false, reason: 'expired', grant } : { ok: false, reason: 'expired' }
  return { ok: true, grant }
}

export interface ArtifactSignerOptions {
  /** SECRETS_KEY. Without it the keys are random per process (links don't survive a restart). */
  secretsKey?: string
  now: () => number
  tokenTtlMs?: number
  pathTtlMs?: number
  cookieTtlMs?: number
}

/** Mints and checks artifact tokens and paths. */
export class ArtifactSigner {
  private tokenKey: Buffer
  private pathKey: Buffer
  private cookieKey: Buffer
  private thumbnailKey: Buffer
  private used = new Map<string, number>()
  /** Thumbnail captures under way on this instance: their nonce and when they run out. */
  private captures = new Map<string, number>()
  readonly tokenTtlMs: number
  readonly pathTtlMs: number
  readonly cookieTtlMs: number

  constructor(private opts: ArtifactSignerOptions) {
    const base = opts.secretsKey ?? randomBytes(32).toString('hex')
    this.tokenKey = deriveKey(base, 'artifact token')
    this.pathKey = deriveKey(base, 'artifact path')
    this.cookieKey = deriveKey(base, 'artifact cookie')
    this.thumbnailKey = deriveKey(base, 'artifact thumbnail')
    this.tokenTtlMs = opts.tokenTtlMs ?? ARTIFACT_TOKEN_TTL_MS
    this.pathTtlMs = opts.pathTtlMs ?? ARTIFACT_PATH_TTL_MS
    this.cookieTtlMs = opts.cookieTtlMs ?? ARTIFACT_COOKIE_TTL_MS
  }

  /** A short-lived, single-use token for one version, to one viewer. */
  token(scope: ArtifactScope & { download?: boolean }): { token: string; expiresAt: number } {
    const now = this.opts.now()
    const expiresAt = now + this.tokenTtlMs
    const nonce = randomBytes(12).toString('base64url')
    return { token: TOKEN_PREFIX + sign(this.tokenKey, { ...scope, issuedAt: now, expiresAt, nonce }), expiresAt }
  }

  /** Checks a token without using it up. */
  checkToken(token: string): ArtifactVerify {
    if (!token.startsWith(TOKEN_PREFIX)) return { ok: false, reason: 'malformed' }
    const r = open(this.tokenKey, token.slice(TOKEN_PREFIX.length), this.opts.now())
    if (r.ok && (!r.grant.nonce || this.used.has(r.grant.nonce)))
      return { ok: false, reason: r.grant.nonce ? 'used' : 'malformed' }
    return r
  }

  /** Checks a token and uses it up: the same token never works twice (on this instance). */
  redeemToken(token: string): ArtifactVerify {
    const r = this.checkToken(token)
    if (!r.ok) return r
    const now = this.opts.now()
    for (const [n, exp] of this.used) if (exp <= now) this.used.delete(n)
    this.used.set(r.grant.nonce!, r.grant.expiresAt)
    return r
  }

  /**
   * The path segment that grants `scope` for `pathTtlMs` from now, for a browser binding when it is opened in a tab of
   * its own. URL-safe (base64url and a dot).
   */
  path(scope: ArtifactScope & { binding?: string }): string {
    const now = this.opts.now()
    return sign(this.pathKey, {
      artifactId: scope.artifactId,
      version: scope.version,
      contactId: scope.contactId,
      issuedAt: now,
      expiresAt: now + this.pathTtlMs,
      ...(scope.binding ? { binding: scope.binding } : {}),
    })
  }

  /** Checks a path; with `allowExpired`, an expired one's grant comes back too (to mint it anew for its browser). */
  checkPath(value: string, opts: { allowExpired?: boolean } = {}): ArtifactVerify {
    return open(this.pathKey, value, this.opts.now(), opts.allowExpired)
  }

  /** The browser cookie's value for a viewer of an artifact, with its binding; valid `cookieTtlMs`. */
  cookie(scope: { artifactId: string; contactId: string; binding: string }): { value: string; maxAgeS: number } {
    const now = this.opts.now()
    return {
      value: sign(this.cookieKey, {
        artifactId: scope.artifactId,
        version: 1,
        contactId: scope.contactId,
        issuedAt: now,
        expiresAt: now + this.cookieTtlMs,
        binding: scope.binding,
      }),
      maxAgeS: Math.floor(this.cookieTtlMs / 1000),
    }
  }

  /**
   * A path for one thumbnail capture of a version: valid until `release` (or `ARTIFACT_THUMBNAIL_TTL_MS`), on this
   * instance only. It names no viewer; what it serves is read-only.
   */
  thumbnailPath(scope: { artifactId: string; version: number }): { path: string; release(): void } {
    const now = this.opts.now()
    for (const [n, exp] of this.captures) if (exp <= now) this.captures.delete(n)
    const nonce = randomBytes(12).toString('base64url')
    const expiresAt = now + ARTIFACT_THUMBNAIL_TTL_MS
    this.captures.set(nonce, expiresAt)
    const path = sign(this.thumbnailKey, {
      artifactId: scope.artifactId,
      version: scope.version,
      contactId: THUMBNAIL_VIEWER,
      issuedAt: now,
      expiresAt,
      nonce,
    })
    return { path, release: () => void this.captures.delete(nonce) }
  }

  /** Checks a thumbnail path: signed, not expired, and its capture still under way. */
  checkThumbnailPath(value: string): ArtifactVerify {
    const r = open(this.thumbnailKey, value, this.opts.now())
    if (!r.ok) return r
    if (!r.grant.nonce || r.grant.contactId !== THUMBNAIL_VIEWER || !this.captures.has(r.grant.nonce))
      return { ok: false, reason: 'used' }
    return r
  }

  checkCookie(value: string): ArtifactVerify {
    const r = open(this.cookieKey, value, this.opts.now())
    return r.ok && !r.grant.binding ? { ok: false, reason: 'malformed' } : r
  }
}
