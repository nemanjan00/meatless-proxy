import type { PreviewShare, PreviewShareAudience } from '@mp/api'
import { Check, Copy, Link2, Share2, X } from 'lucide-react'
import { useState } from 'react'
import { NavLink } from 'react-router'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { Badge } from '@/components/ui/badge.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { expiresPhrase, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/** Who a share opens for, in words. */
export const AUDIENCE_LABEL: Record<PreviewShareAudience, string> = {
  session: 'People who can read the session',
  people: 'Listed people',
  company: 'Everyone signed in',
  public: 'Anyone with the link',
  slack_channel: 'Members of a Slack channel',
}

const EXPIRY = [
  { value: '1 hour', label: '1 hour' },
  { value: '24 hours', label: '24 hours' },
  { value: '7 days', label: '7 days' },
  { value: '30 days', label: '30 days' },
] as const

const live = (s: PreviewShare) => s.status === 'active' || s.status === 'pending'

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('Link copied')
  } catch {
    toast("Couldn't copy the link", { description: 'Select it and copy it by hand.' })
  }
}

/** One share: its link (with copy), audience, expiry, openings, and revoke / approve. */
export function ShareRow({ share, onChange, showSession }: { share: PreviewShare; onChange(): void; showSession?: boolean }) {
  const api = useApi()
  const { can } = useAuth()
  // The app's own address for those who sign in; the key-bearing link for a public share.
  const link = share.publicUrl ?? share.previewUrl ?? share.url
  const act = async (what: () => Promise<unknown>, done: string) => {
    try {
      await what()
      toast(done)
      onChange()
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <div className="flex flex-col gap-1 border-b px-3 py-2 last:border-0" data-testid="preview-share">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-micro text-fg-tertiary">:{share.port}</span>
        <Badge variant="outline" className="text-tiny text-fg-secondary">
          {AUDIENCE_LABEL[share.audience]}
        </Badge>
        {share.status !== 'active' && (
          <Badge
            variant="outline"
            className={cn('text-tiny', share.status === 'pending' ? 'text-status-waiting' : 'text-fg-quaternary')}
          >
            {share.status === 'pending' ? 'Waiting for approval' : share.status}
          </Badge>
        )}
        {showSession && (
          <NavLink to={`/sessions/${share.sessionId}?tab=preview`} className="truncate text-micro text-brand hover:underline">
            Session
          </NavLink>
        )}
        <span className="flex-1" />
        <Button variant="ghost" size="sm" aria-label="Copy link" onClick={() => copy(link)}>
          <Copy /> Copy
        </Button>
        {share.status === 'pending' && can('admin') && (
          <Button variant="ghost" size="sm" onClick={() => act(() => api.approveShare(share.id), 'Share approved')}>
            <Check /> Approve
          </Button>
        )}
        {live(share) && can('member') && (
          <Button variant="ghost" size="sm" onClick={() => act(() => api.revokeShare(share.id), 'Share revoked')}>
            <X /> Revoke
          </Button>
        )}
      </div>
      {share.audience === 'people' ? (
        <ul className="flex flex-col gap-0.5" aria-label="Personal links">
          {(share.personal ?? []).map((p) => (
            <li key={p.contactId} className="flex min-w-0 items-center gap-2 text-micro" data-testid="personal-link">
              <span className={cn('truncate', p.revokedAt ? 'text-fg-quaternary line-through' : 'text-fg-secondary')}>
                Shared with {p.name ?? p.contactId} via personal link
              </span>
              <span className="flex-1" />
              {p.url && !p.revokedAt && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Copy ${p.name ?? p.contactId}'s link`}
                  onClick={() => copy(p.url!)}
                >
                  <Copy />
                </Button>
              )}
              {!p.revokedAt && live(share) && can('member') && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Take ${p.name ?? p.contactId} off`}
                  onClick={() =>
                    act(() => api.revokeSharePerson(share.id, p.contactId), `${p.name ?? 'They'} can't open it any more`)
                  }
                >
                  <X />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <code className="min-w-0 truncate font-mono text-micro text-fg-secondary">{link}</code>
      )}
      {share.audience === 'people' && (
        <span className="text-micro text-fg-quaternary">
          Each link opens the app without signing in, for whoever has it, until the share ends.
        </span>
      )}
      <span className="text-micro text-fg-quaternary">
        {live(share)
          ? expiresPhrase(share.expiresAt)
          : `${share.status} ${timeAgo(share.revokedAt ?? share.endedAt ?? share.expiresAt)} ago`}
        {' · '}
        {share.accessCount ? `opened ${share.accessCount}×, last ${timeAgo(share.lastAccessAt)} ago` : 'not opened yet'}
        {' · '}
        shared by {share.createdBy.startsWith('employee:') ? 'the employee' : 'a person'} {timeAgo(share.createdAt)} ago
      </span>
    </div>
  )
}

/**
 * A session's shares of its ports (docs/spec.md "Sharing a port"): ngrok-style links that open the app full-screen
 * for their audience. Members share a port; admins share publicly at once, others' public shares wait for approval.
 */
export function PreviewShares({ sessionId, port }: { sessionId: string; port: number }) {
  const api = useApi()
  const { can } = useAuth()
  const list = useLoad((a) => a.sessionShares(sessionId), [sessionId])
  const [audience, setAudience] = useState<PreviewShareAudience>('session')
  const [expiresIn, setExpiresIn] = useState<string>('24 hours')
  const [busy, setBusy] = useState(false)
  const [showOld, setShowOld] = useState(false)

  const share = async () => {
    setBusy(true)
    try {
      const s = await api.createShare(sessionId, { port, audience, expiresIn })
      toast(s.status === 'pending' ? 'Shared: waiting for an admin to approve it' : 'Shared', {
        description: s.publicUrl ?? s.url,
      })
      list.reload()
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const items = list.data ?? []
  const shown = showOld ? items : items.filter(live)
  return (
    <section className="flex flex-col gap-2" data-testid="preview-shares" aria-label="Shares">
      <div className="flex flex-wrap items-center gap-2">
        <Share2 className="size-4 text-fg-tertiary" />
        <span className="text-mini text-fg-secondary">Shares</span>
        <span className="text-micro text-fg-quaternary">Links that open the app full-screen, for the people you pick.</span>
        <span className="flex-1" />
        {items.some((s) => !live(s)) && (
          <Button variant="ghost" size="sm" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Hide ended' : 'Show ended'}
          </Button>
        )}
      </div>
      {can('member') && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Who it opens for"
            className="h-7 rounded-md border bg-transparent px-2 text-mini"
            value={audience}
            onChange={(e) => setAudience(e.target.value as PreviewShareAudience)}
          >
            <option value="session">{AUDIENCE_LABEL.session}</option>
            <option value="company">{AUDIENCE_LABEL.company}</option>
            <option value="public">{can('admin') ? AUDIENCE_LABEL.public : `${AUDIENCE_LABEL.public} (needs approval)`}</option>
          </select>
          <select
            aria-label="Expires after"
            className="h-7 rounded-md border bg-transparent px-2 text-mini"
            value={expiresIn}
            onChange={(e) => setExpiresIn(e.target.value)}
          >
            {EXPIRY.map((x) => (
              <option key={x.value} value={x.value}>
                {x.label}
              </option>
            ))}
          </select>
          <Button size="sm" variant="secondary" onClick={share} disabled={busy}>
            <Link2 /> Share :{port}
          </Button>
        </div>
      )}
      {list.error && !list.data ? (
        <ErrorState error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <LoadingRows rows={1} />
      ) : shown.length ? (
        <div className="rounded-lg border">
          {shown.map((s) => (
            <ShareRow key={s.id} share={s} onChange={list.reload} />
          ))}
        </div>
      ) : (
        <EmptyState text="Nothing shared." />
      )}
    </section>
  )
}

/** Settings → Shares: every share, with pending public shares to approve (admins). */
export function SharesSettings() {
  const list = useLoad((a) => a.allShares(), [])
  const [showOld, setShowOld] = useState(false)
  if (list.error && !list.data) return <ErrorState error={list.error} retry={list.reload} />
  if (!list.data) return <LoadingRows rows={3} />
  const items = list.data.shares
  const pending = items.filter((s) => s.status === 'pending')
  const active = items.filter((s) => s.status === 'active')
  const old = items.filter((s) => !live(s))
  return (
    <div className="flex flex-col gap-5" data-testid="shares-settings">
      <p className="text-mini text-fg-tertiary">
        Links to apps running in employees' environments. Each opens the app full-screen on the preview origin for its audience,
        until it expires, is revoked or its environment stops.{' '}
        {list.data.publicShares
          ? 'Public shares (no sign-in) are allowed, and each needs an admin to approve it.'
          : 'Public shares (no sign-in) are turned off on this server.'}
      </p>
      {pending.length > 0 && (
        <div>
          <h3 className="mb-2 text-mini font-medium text-foreground">Waiting for approval</h3>
          <div className="rounded-xl border">
            {pending.map((s) => (
              <ShareRow key={s.id} share={s} onChange={list.reload} showSession />
            ))}
          </div>
        </div>
      )}
      <div>
        <h3 className="mb-2 text-mini font-medium text-foreground">Active</h3>
        {active.length ? (
          <div className="rounded-xl border bg-card">
            {active.map((s) => (
              <ShareRow key={s.id} share={s} onChange={list.reload} showSession />
            ))}
          </div>
        ) : (
          <p className="rounded-xl border border-dashed px-4 py-6 text-center text-mini text-fg-tertiary">
            No active shares. An employee shares a port of its environment when someone asks to see an app.
          </p>
        )}
      </div>
      {old.length > 0 && (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Hide' : 'Show'} ended, expired and revoked ({old.length})
          </Button>
          {showOld && (
            <div className="mt-2 rounded-xl border">
              {old.map((s) => (
                <ShareRow key={s.id} share={s} onChange={list.reload} showSession />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
