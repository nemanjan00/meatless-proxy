/**
 * Where people go after signing in, and how other features send someone to sign in first.
 *
 * A return-to address is a path on the harness itself: never another site, never the sign-in pages
 * (a loop), and under `/auth/` only the hand-off routes (`HANDOFF_PREFIX`). A hand-off route is how a
 * live preview or a shared artifact, which live on another origin, get a signed-in visitor: the visitor
 * signs in here, comes back to the hand-off route on the harness's origin, and that route hands them a
 * scoped token for the other origin. An absolute URL is accepted only on the harness's own origin
 * (`PUBLIC_URL`), and becomes its path.
 */

/** Hand-off routes (previews, artifacts) live under this prefix: the one part of `/auth/` a return-to may name. */
export const HANDOFF_PREFIX = '/auth/handoff/'

/** Longer return-to addresses are refused (a hand-off route's query carries a little, never kilobytes). */
const MAX_LENGTH = 2048

/**
 * A safe place to go after signing in, `/` when `next` isn't one. `publicUrl` (the harness's `PUBLIC_URL`)
 * lets an absolute URL on the harness's own origin through, as its path.
 */
export function safeNext(next: string | null | undefined, publicUrl?: string): string {
  if (!next || next.length > MAX_LENGTH) return '/'
  let path = next
  if (!next.startsWith('/')) {
    if (!publicUrl) return '/'
    let u: URL
    try {
      u = new URL(next)
    } catch {
      return '/'
    }
    if (u.origin !== new URL(publicUrl).origin || u.username || u.password) return '/'
    path = `${u.pathname}${u.search}${u.hash}`
  }
  // `//host` and `/\host` are other sites to a browser; control characters and whitespace split or fold headers.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\u0000- \u007f]/.test(path)) return '/'
  // Percent-encoded slashes and backslashes at the start are the same trick, once something decodes them.
  if (/^\/(%2f|%5c)/i.test(path)) return '/'
  const lower = path.toLowerCase()
  if (lower === '/login' || lower.startsWith('/login?') || lower.startsWith('/login/') || lower.startsWith('/login#')) return '/'
  if (lower.startsWith('/auth/') && !lower.startsWith(HANDOFF_PREFIX)) return '/'
  // `..` could climb out of the hand-off prefix once the path is normalized.
  if (lower.startsWith(HANDOFF_PREFIX) && /(^|\/)(\.|%2e){2}(\/|$|\?|#)/i.test(path)) return '/'
  return path
}

export interface SignInUrlOptions {
  /** Go straight to one way of signing in (`slack`, or `google`: the OIDC provider) instead of the sign-in page's choice. */
  provider?: 'slack' | 'google'
  /** The harness's `PUBLIC_URL`: the address becomes absolute (for links from another origin, e.g. a preview). */
  publicUrl?: string
}

/**
 * The address that signs someone in and then sends them to `next` (see `safeNext`): `/auth/signin?next=…`.
 * Someone already signed in goes straight on. For a live preview's or an artifact's bounce page: pass the
 * hand-off route (under `HANDOFF_PREFIX`) as `next`.
 */
export function signInUrl(next: string, opts: SignInUrlOptions = {}): string {
  const q = new URLSearchParams({ next: safeNext(next, opts.publicUrl) })
  if (opts.provider) q.set('provider', opts.provider)
  const path = `/auth/signin?${q.toString()}`
  return opts.publicUrl ? `${new URL(opts.publicUrl).origin}${path}` : path
}
