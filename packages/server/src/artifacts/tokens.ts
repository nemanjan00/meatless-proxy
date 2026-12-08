import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { deriveKey } from '../previews/tokens.ts'

/**
 * Artifact tokens and artifact paths (docs/spec.md#artifacts). Both are signed with HMAC-SHA256 under keys of their
 * own, derived from SECRETS_KEY like the preview keys, and scoped to one version of one artifact and one viewer.
 *
 * - A **token** lives about 5 minutes and works once: the UI mints it for the signed-in viewer, and the artifact
 *   origin exchanges it for a path.
 * - A **path** (`/__mp_preview/artifacts/v/<path token>/…`) lives a few hours. It is the viewer's access to that
 *   version: the page and its files resolve under it, so nothing needs a cookie. An artifact page runs as an opaque
 *   origin (CSP `sandbox`), where cookies wouldn't be sent anyway, and its CSP only allows loading from this path.
 *
 * The two use different keys, so one can never stand in for the other.
 */

export const ARTIFACT_TOKEN_TTL_MS = 5 * 60_000
export const ARTIFACT_PATH_TTL_MS = 4 * 3600_000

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
}

export type ArtifactVerify =
  | { ok: true; grant: ArtifactGrant }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' | 'used' }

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
  }
  const body = b64(JSON.stringify(wire))
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
}

function open(key: Buffer, value: string, now: number): ArtifactVerify {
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
  if (now >= w.x) return { ok: false, reason: 'expired' }
  return {
    ok: true,
    grant: {
      artifactId: w.a,
      version: w.n,
      contactId: w.c,
      issuedAt: w.i,
      expiresAt: w.x,
      ...(w.o ? { nonce: w.o } : {}),
      ...(w.d === 1 ? { download: true } : {}),
    },
  }
}

export interface ArtifactSignerOptions {
  /** SECRETS_KEY. Without it the keys are random per process (links don't survive a restart). */
  secretsKey?: string
  now: () => number
  tokenTtlMs?: number
  pathTtlMs?: number
}

/** Mints and checks artifact tokens and paths. */
export class ArtifactSigner {
  private tokenKey: Buffer
  private pathKey: Buffer
  private used = new Map<string, number>()
  readonly tokenTtlMs: number
  readonly pathTtlMs: number

  constructor(private opts: ArtifactSignerOptions) {
    const base = opts.secretsKey ?? randomBytes(32).toString('hex')
    this.tokenKey = deriveKey(base, 'artifact token')
    this.pathKey = deriveKey(base, 'artifact path')
    this.tokenTtlMs = opts.tokenTtlMs ?? ARTIFACT_TOKEN_TTL_MS
    this.pathTtlMs = opts.pathTtlMs ?? ARTIFACT_PATH_TTL_MS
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

  /** The path segment that grants `scope` for `pathTtlMs` from now. URL-safe (base64url and a dot). */
  path(scope: ArtifactScope): string {
    const now = this.opts.now()
    return sign(this.pathKey, {
      artifactId: scope.artifactId,
      version: scope.version,
      contactId: scope.contactId,
      issuedAt: now,
      expiresAt: now + this.pathTtlMs,
    })
  }

  checkPath(value: string): ArtifactVerify {
    return open(this.pathKey, value, this.opts.now())
  }
}
