import type { OAuthConsentRequest } from '@mp/api'
import { Bot, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button } from '@/components/ui/button.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'

/** What an app may do once approved, per MCP server (docs/spec.md "Signing in apps with OAuth"). */
function abilities(r: OAuthConsentRequest, member: boolean): string[] {
  if (r.resource === 'admin')
    return [
      'Everything you can do as an admin in Settings: employees, integrations, triggers, secrets (setting, never reading), limits, people and the kill switch',
      'Read every session and run, private ones included',
      'It acts as you: its changes are recorded as yours',
    ]
  return [
    'Read and search the chat, sessions and docs you can see',
    member
      ? 'Ask employees for things and take part in chat as its own agent, on your behalf'
      : 'Not post: your access is read only',
    'Check on the work you started, and get replies as they come',
  ]
}

/** Sends the browser on to the app (its redirect URI, outside this app). */
function leave(url: string) {
  window.location.assign(url)
}

/**
 * The consent screen of an app signing in with OAuth (`/oauth/consent?request=`): which app, where it returns, what it
 * may do as you. Approve or deny sends the browser back to the app.
 */
export function OAuthConsentPage() {
  const api = useApi()
  const { me, can } = useAuth()
  const [params] = useSearchParams()
  const id = params.get('request') ?? ''
  const req = useLoad((a) => a.oauthRequest(id), [id])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const r = req.data

  const decide = async (approve: boolean) => {
    if (!r) return
    setBusy(true)
    setError(null)
    try {
      const d = approve ? await api.approveOAuthRequest(r.id, r.csrf) : await api.denyOAuthRequest(r.id, r.csrf)
      leave(d.redirect)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  const guest = me?.access === 'guest'
  return (
    <main className="flex min-h-svh items-center justify-center bg-background px-4" data-testid="oauth-consent">
      <div className="w-full max-w-[440px] rounded-xl border bg-card p-6 shadow-[0_4px_24px_#00000033]">
        <div className="mb-6 flex items-center gap-2 text-fg-secondary">
          <span className="flex size-6 items-center justify-center rounded-md bg-brand text-tiny font-semibold text-white">
            mp
          </span>
          <span className="font-medium">vegan</span>
        </div>
        {req.loading && !r && <div className="h-40" aria-busy="true" />}
        {(req.error || guest) && !r && (
          <>
            <h1 className="text-title2 font-semibold text-foreground">Can't connect this app</h1>
            <p role="alert" className="mt-3 text-small text-fg-secondary">
              {guest
                ? "Guests can't connect apps to vegan. Ask an admin for an access."
                : 'This sign-in request expired or was already answered. Start again from the app.'}
            </p>
          </>
        )}
        {r && (
          <>
            <h1 className="text-title2 font-semibold text-foreground">
              <Bot className="mr-2 inline size-5 align-[-3px] text-fg-tertiary" />
              {r.client.name} wants to connect
            </h1>
            <p className="mt-3 text-small text-fg-secondary">
              It will use <code className="font-mono text-micro">{r.resourceUrl}</code> as you
              {me?.name ? ` (${me.name})` : ''}, with your access.
            </p>
            <div className="mt-4 rounded-lg border bg-background px-3 py-2 text-small">
              <div className="text-fg-tertiary">The answer goes to</div>
              <div className="font-mono text-foreground" data-testid="oauth-redirect-host">
                {r.redirectHost}
              </div>
              <div className="mt-1 text-micro text-fg-quaternary">
                The name is what the app calls itself. Approve only if you started this from that app.
              </div>
            </div>
            <div className="mt-4 text-small text-fg-tertiary">It will be able to:</div>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-small text-fg-secondary">
              {abilities(r, can('member')).map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
            <p className="mt-3 text-micro text-fg-quaternary">
              It can't do more than you can, and you can disconnect it any time in Settings → API tokens.
            </p>
            {(r.refusal || error) && (
              <p role="alert" className="mt-4 rounded-md border border-[var(--red)]/40 bg-[var(--red)]/10 px-3 py-2 text-mini">
                <ShieldAlert className="mr-1 inline size-3.5 align-[-2px]" />
                {r.refusal ?? error}
              </p>
            )}
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => decide(false)}>
                Deny
              </Button>
              {!r.refusal && (
                <Button disabled={busy} onClick={() => decide(true)}>
                  Approve
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </main>
  )
}
