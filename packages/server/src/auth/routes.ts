import type * as Api from '@mp/api'
import { DeniedError, LimitError, errorMessage } from '@mp/core'
import { Hono, type Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { Services } from '../services.ts'
import { hostedDomains } from '../config.ts'
import { createMcpToken } from '../tokens.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import { getApiToken, listApiTokens, revokeApiToken } from './api-tokens.ts'
import {
  SESSION_COOKIE,
  clearSessionCookies,
  clientAddress,
  principalOf,
  secureCookies,
  setSessionCookies,
  signedIn,
  type Principal,
} from './guard.ts'
import { OidcClient, OidcDomainError, openCookie, sealCookie, type OidcPending } from './oidc.ts'
import { RateLimiter } from './rate-limit.ts'
import {
  SESSION_TTL_MS,
  consumeLoginLink,
  contactByEmail,
  createAuthSession,
  createLoginLink,
  endAuthSession,
  findContact,
} from './sessions.ts'
import { accessOf, guestable, NO_ACCESS } from './access.ts'
import { safeNext } from './return-to.ts'
import { sharedSessions } from './shared.ts'
import { SlackSignIn, SlackWorkspaceError, matchSlackContact } from './slack.ts'

const OIDC_COOKIE = 'mp_oidc'
const SLACK_COOKIE = 'mp_slack'

export interface AuthRoutesOptions {
  /** A key for signing the OIDC state cookie (SECRETS_KEY, or a random one per process). */
  cookieKey: string
  /** Replaces `fetch` for the OIDC provider (tests). */
  fetch?: typeof fetch
  /** Failed sign-in attempts per client address per minute before it is refused. Default 20. */
  loginLimit?: number
}

/** Whether a `Referer` is Slack (`slack.com` or a workspace's `<name>.slack.com`): the person came from a link there. */
export function fromSlack(referer: string | undefined): boolean {
  if (!referer) return false
  try {
    const u = new URL(referer)
    return u.protocol === 'https:' && (u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com'))
  } catch {
    return false
  }
}

const loginError = (c: Context, code: string) => c.redirect(`/login?error=${encodeURIComponent(code)}`, 303)

/**
 * Sign-in, sign-out and token routes:
 * - `GET /auth/login?token=&next=`: a one-time link becomes a session cookie
 * - `GET /auth/oidc/start?next=` and `GET /auth/oidc/callback`: OIDC (when configured)
 * - `GET /auth/slack/start?next=` and `GET /auth/slack/callback`: Sign in with Slack (when configured)
 * - `GET /auth/signin?next=&provider=`: sign in (if needed) and go to `next` (src/auth/return-to.ts)
 * - `GET /api/shared`: what was shared with you (a guest's home page)
 * - `GET /api/auth/config`: what the login page offers (public)
 * - `GET /api/me`, `POST /api/auth/logout`
 * - `GET|POST /api/auth/tokens`, `DELETE /api/auth/tokens/:id`: API tokens (others' tokens: admins)
 * - `POST /api/auth/links`: a sign-in link for someone (admins)
 */
export function authRoutes(s: Services, opts: AuthRoutesOptions): Hono {
  const app = new Hono()
  const cfg = s.config
  const now = () => s.clock.now()
  const logins = new RateLimiter(opts.loginLimit ?? 20, 60_000, now)
  const issuing = new RateLimiter(30, 60_000, now)
  const oidc =
    cfg.OIDC_ISSUER && cfg.OIDC_CLIENT_ID && cfg.OIDC_CLIENT_SECRET && cfg.OIDC_REDIRECT_URL
      ? new OidcClient(
          {
            issuer: cfg.OIDC_ISSUER,
            clientId: cfg.OIDC_CLIENT_ID,
            clientSecret: cfg.OIDC_CLIENT_SECRET,
            redirectUrl: cfg.OIDC_REDIRECT_URL,
            ...(cfg.OIDC_HOSTED_DOMAIN ? { hostedDomains: hostedDomains(cfg.OIDC_HOSTED_DOMAIN) } : {}),
          },
          { ...(opts.fetch ? { fetch: opts.fetch } : {}), now },
        )
      : null
  const slack = SlackSignIn.fromConfig(cfg, { ...(opts.fetch ? { fetch: opts.fetch } : {}), now })
  const next = (v: string | null | undefined) => safeNext(v, cfg.PUBLIC_URL)

  /** Brute-force protection: an address with too many failed sign-ins in a minute is refused for a while. */
  const blocked = (c: Context) => {
    const addr = clientAddress(c, cfg.TRUST_PROXY)
    if (!logins.blocked(addr)) return false
    c.header('retry-after', String(logins.retryAfter(addr)))
    return true
  }
  const failed = (c: Context, code: string) => {
    logins.hit(clientAddress(c, cfg.TRUST_PROXY))
    return loginError(c, code)
  }

  const startSession = async (c: Context, contactId: string, via: 'link' | 'oidc' | 'slack', to: string, guest = false) => {
    const id = await createAuthSession(s, contactId, via, guest ? { guest } : {})
    setSessionCookies(c, s, id, Math.floor(SESSION_TTL_MS / 1000))
    s.logger.info('signed in', { contactId, via, ...(guest ? { guest } : {}) })
    return c.redirect(next(to), 303)
  }

  /** The short-lived cookie that carries a sign-in's state, nonce and PKCE verifier to its callback. */
  const pendingCookie = (c: Context, name: string, path: string, value: string, maxAge = 600) =>
    setCookie(c, name, value, { httpOnly: true, secure: secureCookies(c, s), sameSite: 'Lax', path, maxAge })

  // ── Sign-in links ────────────────────────────────────────────────────────

  app.get('/auth/login', async (c) => {
    if (blocked(c)) return loginError(c, 'too_many_attempts')
    const token = c.req.query('token') ?? ''
    const contactId = token ? await consumeLoginLink(s, token) : null
    if (!contactId) return failed(c, 'invalid_link')
    return startSession(c, contactId, 'link', c.req.query('next') ?? '/')
  })

  app.post('/api/auth/links', async (c) => {
    const me = principalOf(c)
    if (!issuing.hit(me.contactId)) throw new LimitError('too many sign-in links, try again in a minute')
    const body = await jsonBody<{ contactId?: unknown; email?: unknown }>(c)
    const who = typeof body.contactId === 'string' ? body.contactId : typeof body.email === 'string' ? body.email : ''
    if (!who) throw new BadRequestError('contactId or email is required')
    const contactId = await findContact(s, who)
    if (!contactId) throw new BadRequestError(`no contact ${who}`)
    const link = await createLoginLink(s, contactId, { createdBy: me.contactId })
    s.logger.info('sign-in link created', { contactId, by: me.contactId })
    return c.json({ contactId, url: link.url, expiresAt: link.expiresAt } satisfies Api.LoginLink, 201)
  })

  // ── OIDC ─────────────────────────────────────────────────────────────────

  app.get('/api/auth/config', (c) =>
    c.json({
      oidc: !!oidc,
      ...(oidc?.settings.hostedDomains?.length
        ? { hostedDomain: oidc.settings.hostedDomains[0]!, hostedDomains: oidc.settings.hostedDomains }
        : {}),
      ...(slack ? { slack: true } : {}),
    } satisfies Api.AuthConfig),
  )

  app.get('/auth/oidc/start', async (c) => {
    if (!oidc) return loginError(c, 'oidc_off')
    if (blocked(c)) return loginError(c, 'too_many_attempts')
    try {
      const { url, pending } = await oidc.start(next(c.req.query('next')))
      pendingCookie(c, OIDC_COOKIE, '/auth/oidc', sealCookie(pending, opts.cookieKey))
      return c.redirect(url, 302)
    } catch (err) {
      s.logger.warn('oidc start failed', { err: errorMessage(err) })
      return loginError(c, 'oidc_unavailable')
    }
  })

  app.get('/auth/oidc/callback', async (c) => {
    if (!oidc) return loginError(c, 'oidc_off')
    if (blocked(c)) return loginError(c, 'too_many_attempts')
    const pending = openCookie<OidcPending>(getCookie(c, OIDC_COOKIE), opts.cookieKey)
    pendingCookie(c, OIDC_COOKIE, '/auth/oidc', '', 0)
    let email: string
    let name: string | undefined
    try {
      const q = c.req.query()
      const who = await oidc.finish({ ...q }, pending)
      email = who.email
      name = who.name
    } catch (err) {
      if (err instanceof OidcDomainError) {
        s.logger.warn('oidc sign-in refused: account not from the hosted domain', { hd: err.got ?? null })
        return failed(c, 'oidc_domain')
      }
      s.logger.warn('oidc sign-in failed', { err: errorMessage(err) })
      return failed(c, 'oidc_failed')
    }
    let contact = await contactByEmail(s, email)
    // With a hosted domain, every account from it is someone in the company (the provider vouches for the domain):
    // one the directory doesn't know yet is added as a person without access, who signs in as a guest. Most people
    // work with the employees in Slack and only open what is shared with them.
    if (!contact && cfg.OIDC_HOSTED_DOMAIN) {
      const created = await s.directory.contacts.create({
        kind: 'person',
        name: name ?? email.split('@')[0]!,
        email: email.toLowerCase(),
        status: 'active',
        access: NO_ACCESS,
        source: 'oidc',
      } as Parameters<typeof s.directory.contacts.create>[0])
      contact = created as unknown as NonNullable<typeof contact>
      s.logger.info('oidc sign-in: added a person from the hosted domain, as a guest', { contactId: created.id })
    }
    if (!contact) {
      // Without a hosted domain nobody is created: an admin adds the person to the directory first.
      s.logger.info('oidc sign-in refused: no contact with that email')
      return failed(c, 'unknown_user')
    }
    if (accessOf(contact)) return startSession(c, contact.id, 'oidc', pending?.next ?? '/')
    // Someone without access signs in as a guest: only what is shared with them.
    if (guestable(contact)) return startSession(c, contact.id, 'oidc', pending?.next ?? '/', true)
    s.logger.info('oidc sign-in refused: no access', { contactId: contact.id })
    return failed(c, 'no_access')
  })

  // ── Sign in with Slack ───────────────────────────────────────────────────

  app.get('/auth/slack/start', async (c) => {
    if (!slack) return loginError(c, 'slack_off')
    if (blocked(c)) return loginError(c, 'too_many_attempts')
    try {
      const { url, pending } = await slack.start(next(c.req.query('next')))
      pendingCookie(c, SLACK_COOKIE, '/auth/slack', sealCookie(pending, opts.cookieKey))
      return c.redirect(url, 302)
    } catch (err) {
      s.logger.warn('slack sign-in start failed', { err: errorMessage(err) })
      return loginError(c, 'slack_unavailable')
    }
  })

  app.get('/auth/slack/callback', async (c) => {
    if (!slack) return loginError(c, 'slack_off')
    if (blocked(c)) return loginError(c, 'too_many_attempts')
    const pending = openCookie<OidcPending>(getCookie(c, SLACK_COOKIE), opts.cookieKey)
    pendingCookie(c, SLACK_COOKIE, '/auth/slack', '', 0)
    let who: Awaited<ReturnType<SlackSignIn['finish']>>
    try {
      who = await slack.finish({ ...c.req.query() }, pending)
    } catch (err) {
      if (err instanceof SlackWorkspaceError) {
        s.logger.warn('slack sign-in refused: another workspace', { team: err.got ?? null })
        return failed(c, 'slack_workspace')
      }
      s.logger.warn('slack sign-in failed', { err: errorMessage(err) })
      return failed(c, 'slack_failed')
    }
    const match = await matchSlackContact(s, who)
    if (match.kind === 'refused') {
      // Nobody is created: the Slack integration (or an admin) adds people to the directory first.
      s.logger.info('slack sign-in refused', { reason: match.reason, ...(match.contactId ? { contactId: match.contactId } : {}) })
      return failed(c, match.reason)
    }
    return startSession(c, match.contact.id, 'slack', pending?.next ?? '/', match.kind === 'guest')
  })

  /**
   * Signs someone in (if they aren't) and sends them on to `next`: the entry point for links from elsewhere,
   * e.g. a live preview's bounce page for a visitor without a sign-in (`signInUrl` in src/auth/return-to.ts).
   * One click for people who live in Slack: when Sign in with Slack is set up, it goes straight to Slack with
   * `provider=slack`, when Slack is the only provider (no OIDC), or when the link was opened from Slack (its
   * `Referer`). `provider=login` always shows the sign-in page, which offers every way.
   */
  app.get('/auth/signin', async (c) => {
    const to = next(c.req.query('next'))
    if (await signedIn(c, s).catch(() => null)) return c.redirect(to, 303)
    const provider = c.req.query('provider')
    if (slack && provider !== 'login' && (provider === 'slack' || !oidc || fromSlack(c.req.header('referer'))))
      return c.redirect(`/auth/slack/start?next=${encodeURIComponent(to)}`, 303)
    // Google (OIDC) as the one click: asked for, or the only way to sign in besides links.
    if (oidc && provider !== 'login' && (provider === 'oidc' || provider === 'google' || !slack))
      return c.redirect(`/auth/oidc/start?next=${encodeURIComponent(to)}`, 303)
    return c.redirect(`/login?next=${encodeURIComponent(to)}`, 303)
  })

  // ── What was shared with you (a guest's home page) ──────────────────────

  app.get('/api/shared', async (c) => c.json({ sessions: await sharedSessions(s, principalOf(c)) } satisfies Api.SharedWithMe))

  // ── Current user and sign-out ───────────────────────────────────────────

  app.get('/api/me', (c) => {
    const p = principalOf(c)
    return c.json({
      contactId: p.contactId,
      name: p.name,
      access: p.access,
      ...(p.email ? { email: p.email } : {}),
      via: p.via,
      deployment: {
        defaultNetwork: cfg.DEFAULT_NETWORK,
        directNetwork: cfg.DOCKER_DIRECT_NETWORK,
        gitlabBaseUrl: (cfg.GITLAB_BASE_URL ?? 'https://gitlab.com').replace(/\/+$/, ''),
        githubBaseUrl: (cfg.GITHUB_BASE_URL ?? 'https://github.com').replace(/\/+$/, ''),
      },
    } satisfies Api.Me)
  })

  app.post('/api/auth/logout', async (c) => {
    const p = principalOf(c)
    const cookie = getCookie(c, SESSION_COOKIE)
    if (p.via === 'session' && cookie) await endAuthSession(s, cookie)
    clearSessionCookies(c, s)
    return c.body(null, 204)
  })

  // ── API tokens (the same tokens as MCP tokens) ──────────────────────────

  /** The contact a token request is for: yourself, or anyone for admins. */
  const tokenOwner = (p: Principal, contactId: unknown): string => {
    if (contactId === undefined || contactId === null || contactId === '' || contactId === p.contactId) return p.contactId
    if (typeof contactId !== 'string') throw new BadRequestError('contactId must be a string')
    if (p.access !== 'admin') throw new DeniedError("only admins can manage other people's tokens")
    return contactId
  }

  app.get('/api/auth/tokens', async (c) => {
    const p = principalOf(c)
    const all = c.req.query('all') === 'true'
    if (all && p.access !== 'admin') throw new DeniedError('only admins can list every token')
    const list = await listApiTokens(s, all ? undefined : tokenOwner(p, c.req.query('contactId')))
    return c.json(list satisfies Api.ApiToken[])
  })

  const createToken = async (c: Context) => {
    const p = principalOf(c)
    if (!issuing.hit(p.contactId)) throw new LimitError('too many new tokens, try again in a minute')
    const body = await jsonBody<{ contactId?: unknown; name?: unknown }>(c)
    const contactId = tokenOwner(p, body.contactId)
    if (body.name !== undefined && typeof body.name !== 'string') throw new BadRequestError('name must be a string')
    const contact = await s.directory.contacts.require(contactId)
    if (!accessOf(contact)) throw new DeniedError('tokens are for people: AI employees act with their own permissions')
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : undefined
    const t = await createMcpToken(s, contactId, name)
    s.logger.info('api token created', { tokenId: t.id, contactId, by: p.contactId })
    return c.json({ ...(await getApiToken(s, t.id)), token: t.token } satisfies Api.CreatedApiToken, 201)
  }
  app.post('/api/auth/tokens', createToken)
  app.post('/api/mcp/tokens', createToken)

  app.delete('/api/auth/tokens/:id', async (c) => {
    const p = principalOf(c)
    const t = await getApiToken(s, c.req.param('id'))
    tokenOwner(p, t.contactId)
    const r = await revokeApiToken(s, t.id)
    s.logger.info('api token revoked', { tokenId: t.id, by: p.contactId })
    return c.json(r satisfies Api.ApiToken)
  })

  return app
}
