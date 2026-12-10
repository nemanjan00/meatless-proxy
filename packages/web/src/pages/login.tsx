import type { AuthConfig } from '@mp/api'
import { KeyRound, Mail, MessageSquare } from 'lucide-react'
import { useEffect } from 'react'
import { Navigate, useSearchParams } from 'react-router'
import { Button } from '@/components/ui/button.tsx'
import { useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'

/** What went wrong, from `/login?error=` (set by the server's sign-in routes). */
export const LOGIN_ERRORS: Record<string, string> = {
  invalid_link: 'That sign-in link has expired or was already used. Ask for a new one.',
  too_many_attempts: 'Too many sign-in attempts. Wait a minute, then try again.',
  unknown_user: 'Nobody in the directory has that email address. Ask an admin to add you.',
  oidc_failed: "Signing in with your identity provider didn't work. Try again.",
  oidc_unavailable: "The identity provider can't be reached right now. Try again in a moment.",
  oidc_off: 'Single sign-on is not set up here. Use a sign-in link.',
  slack_failed: "Signing in with Slack didn't work. Try again.",
  slack_unavailable: "Slack can't be reached right now. Try again in a moment.",
  slack_off: 'Sign in with Slack is not set up here. Use a sign-in link.',
  slack_workspace: "That Slack account is from another workspace. Sign in with your company's Slack.",
  no_access: "You can't sign in here. Ask an admin to give you access.",
}

/** "a.com", "a.com or b.com", "a.com, b.com or c.com". */
function orList(xs: string[]): string {
  return xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}` : (xs[0] ?? '')
}

/** The message for `/login?error=`: some need the login config (e.g. the required domain). */
export function loginError(error: string, config?: AuthConfig): string {
  if (error === 'oidc_domain')
    return config?.hostedDomain
      ? `This account is not from ${orList(config.hostedDomains?.length ? config.hostedDomains : [config.hostedDomain])}. Sign in with your work account.`
      : "This account is not from your organization's domain. Sign in with your work account."
  return LOGIN_ERRORS[error] ?? 'Signing in did not work. Try again.'
}

/** Hand-off routes (live previews, shared artifacts) are served by the server, not the app: open them with a page load. */
const HANDOFF_PREFIX = '/auth/handoff/'

/**
 * A local path to return to after signing in (the server checks it again): never another site, the sign-in pages,
 * or `/auth/` other than the hand-off routes.
 */
export function safeNext(next: string | null): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (!next?.startsWith('/') || next.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(next)) return '/'
  const lower = next.toLowerCase()
  if (lower.startsWith('/login') || (lower.startsWith('/auth/') && !lower.startsWith(HANDOFF_PREFIX))) return '/'
  // `..` (or `%2e%2e`) would climb out of the hand-off prefix once the browser normalizes the path, as the server checks.
  if (/(^|\/)(\.|%2e){2}(\/|$|\?|#)/i.test(next)) return '/'
  return next
}

/** Goes to a hand-off route with a full page load once signed in (react-router can't reach a server route). */
function Leave({ to }: { to: string }) {
  useEffect(() => {
    window.location.replace(to)
  }, [to])
  return <div className="h-svh bg-background" aria-busy="true" />
}

/**
 * The login page. People sign in with a one-time link (from an admin, by email,
 * or `npm run login-link`), or with the identity provider when OIDC is set up.
 */
export function LoginPage() {
  const [params] = useSearchParams()
  const { me, loading } = useAuth()
  const config = useLoad((api) => api.authConfig(), [])
  const next = safeNext(params.get('next'))
  const error = params.get('error')
  if (!loading && me) return next.startsWith(HANDOFF_PREFIX) ? <Leave to={next} /> : <Navigate to={next} replace />
  return (
    <main className="flex min-h-svh items-center justify-center bg-background px-4">
      <div className="w-full max-w-[380px] rounded-xl border bg-card p-6 shadow-[0_4px_24px_#00000033]">
        <div className="mb-6 flex items-center gap-2 text-fg-secondary">
          <span className="flex size-6 items-center justify-center rounded-md bg-brand text-tiny font-semibold text-white">
            mp
          </span>
          <span className="font-medium">vegan</span>
        </div>
        <h1 className="text-title2 font-semibold text-foreground">Sign in</h1>
        {error && (
          <p role="alert" className="mt-3 rounded-md border border-[var(--red)]/40 bg-[var(--red)]/10 px-3 py-2 text-mini">
            {loginError(error, config.data)}
          </p>
        )}
        {config.data?.slack && (
          <>
            <Button asChild className="mt-5 w-full">
              <a href={`/auth/slack/start?next=${encodeURIComponent(next)}`}>
                <MessageSquare />
                Sign in with Slack
              </a>
            </Button>
            <p className="mt-2 text-micro text-fg-tertiary">
              Use your company's Slack account. Without an access here, you see only what was shared with you.
            </p>
            <div className="mt-5 flex items-center gap-3 text-micro text-fg-quaternary">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
          </>
        )}
        <div className="mt-4 flex gap-3 text-fg-tertiary">
          <Mail className="mt-0.5 size-4 shrink-0" />
          <p className="text-small">
            Check your email for a sign-in link, or ask an admin for one. A link works once, for 15 minutes.
          </p>
        </div>
        {config.data?.oidc && (
          <>
            <div className="my-5 flex items-center gap-3 text-micro text-fg-quaternary">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
            <Button asChild className="w-full">
              <a href={`/auth/oidc/start?next=${encodeURIComponent(next)}`}>
                <KeyRound />
                Continue with single sign-on
              </a>
            </Button>
          </>
        )}
        <div className="mt-6 text-micro text-fg-quaternary">
          Admins can make a link in Settings, or on the server with
          <code className="mt-1 block whitespace-nowrap font-mono">npm run login-link -- --contact &lt;email&gt;</code>
        </div>
      </div>
    </main>
  )
}
