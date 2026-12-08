import { type ArtifactDetail, type ArtifactKind, type ArtifactOpen, type ArtifactSummary, artifactLinksIn } from '@mp/api'
import { Building2, FileSpreadsheet, FileText, Globe, Lock, Presentation, Users, X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { EmptyState, ErrorState } from '@/components/empty.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useApi, useLoad, useOptionalApi } from '@/lib/api.tsx'
import { formatDateTime, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/**
 * The sandbox of an artifact frame: scripts, links to new tabs, downloads and dialogs, and never
 * `allow-same-origin`: the page runs as an opaque origin even on the artifact origin (docs/spec.md#artifacts).
 */
export const ARTIFACT_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals'

/** An artifact's kind as an icon: a page, a document, or a file (a table). */
export function ArtifactIcon({ kind, className }: { kind: ArtifactKind; className?: string }) {
  const Icon = kind === 'html' ? Presentation : kind === 'markdown' ? FileText : FileSpreadsheet
  return <Icon className={cn('size-4 shrink-0 text-fg-tertiary', className)} aria-hidden />
}

/** Who can see it, as an icon and the short label. */
export function AccessLabel({ access, className }: { access: ArtifactSummary['access']; className?: string }) {
  const Icon =
    access.level === 'public' ? Globe : access.level === 'company' ? Building2 : access.level === 'shared' ? Users : Lock
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1 text-micro text-fg-tertiary', className)} title={access.label}>
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{access.label}</span>
    </span>
  )
}

/**
 * The artifact itself, in a sandboxed frame on the artifact origin: each load asks the API for a fresh short-lived link
 * for you (`POST /api/artifacts/:id/open`), which the artifact origin exchanges for your access to that version.
 */
export function ArtifactFrame({
  artifact,
  version,
  className,
}: {
  artifact: Pick<ArtifactDetail, 'id' | 'title' | 'viewable'>
  version?: number
  className?: string
}) {
  const api = useApi()
  const [open, setOpen] = useState<ArtifactOpen | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const seq = useRef(0)
  const load = useCallback(async () => {
    if (!artifact.viewable) return
    const n = ++seq.current
    try {
      const o = await api.openArtifact(artifact.id, version ? { version } : {})
      if (n !== seq.current) return
      setOpen(o)
      setError(null)
    } catch (e) {
      if (n === seq.current) setError(e instanceof Error ? e : new Error(String(e)))
    }
  }, [api, artifact.id, artifact.viewable, version])
  useEffect(() => {
    load()
  }, [load])

  if (!artifact.viewable)
    return <EmptyState text="Artifacts can't be opened here: the preview listener is off (PREVIEW_PORT is 0)." />
  if (error) return <ErrorState error={error} retry={load} />
  if (!open) return <div className={cn('animate-pulse rounded-lg bg-level-1', className)} aria-busy="true" />
  return (
    <iframe
      key={open.url}
      src={open.url}
      title={artifact.title}
      // Never allow-same-origin: the page is an opaque origin, with no cookies or storage of the artifact origin.
      sandbox={ARTIFACT_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      className={cn('rounded-lg border bg-white', className)}
      data-testid="artifact-frame"
    />
  )
}

/** Opens a version in a new tab, or downloads its page, with a fresh link each time. */
export function useArtifactActions(id: string, version?: number) {
  const api = useApi()
  const openTab = async () => {
    // Opened first, so the browser doesn't block it as a popup; pointed at the link once it's here.
    const tab = window.open('', '_blank')
    try {
      const o = await api.openArtifact(id, version ? { version } : {})
      if (tab) {
        tab.opener = null
        tab.location.href = o.url
      } else window.open(o.url, '_blank', 'noopener,noreferrer')
    } catch (e) {
      tab?.close()
      toast.error(`Couldn't open it: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const download = async () => {
    try {
      const o = await api.openArtifact(id, { ...(version ? { version } : {}), download: true })
      window.location.assign(o.url)
    } catch (e) {
      toast.error(`Couldn't download it: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { openTab, download }
}

interface Named {
  id: string
  name: string
}

/**
 * Who sees an artifact besides the person it was made for and admins: people, harness chat channels (their members),
 * and everyone signed in. A public link is asked for here and approved by an admin, when the deployment allows them.
 */
export function ShareDialog({
  artifact,
  open,
  onOpenChange,
  onSaved,
}: {
  artifact: ArtifactDetail
  open: boolean
  onOpenChange(open: boolean): void
  onSaved(next: ArtifactDetail): void
}) {
  const api = useApi()
  const [people, setPeople] = useState<Named[]>(artifact.sharing.contacts)
  const [channels, setChannels] = useState<Named[]>(artifact.sharing.channels)
  const [company, setCompany] = useState(artifact.sharing.company)
  const [busy, setBusy] = useState(false)
  const companyId = useId()
  useEffect(() => {
    if (!open) return
    setPeople(artifact.sharing.contacts)
    setChannels(artifact.sharing.channels)
    setCompany(artifact.sharing.company)
  }, [open, artifact])

  const save = async () => {
    setBusy(true)
    try {
      const next = await api.shareArtifact(artifact.id, {
        contacts: people.map((p) => p.id),
        channels: channels.map((c) => c.id),
        company,
      })
      onSaved(next)
      onOpenChange(false)
      toast('Sharing saved')
    } catch (e) {
      toast.error(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  const publicAction = async (action: 'request' | 'approve' | 'revoke') => {
    setBusy(true)
    try {
      onSaved(await api.artifactPublic(artifact.id, action))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const chip = (p: Named, remove: () => void) => (
    <span key={p.id} className="inline-flex h-6 items-center gap-1 rounded-full border bg-secondary pr-1 pl-2 text-micro">
      {p.name}
      <button type="button" onClick={remove} aria-label={`Remove ${p.name}`} className="rounded-full p-0.5 hover:bg-accent">
        <X className="size-3" />
      </button>
    </span>
  )
  const pub = artifact.public
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="gap-4 sm:max-w-[520px]" data-testid="share-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">Share “{artifact.title}”</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            {artifact.requesterName ? `${artifact.requesterName} and admins` : 'Admins'} can always open it. Add people, channels
            or everyone signed in.
          </DialogDescription>
        </DialogHeader>
        <section className="flex flex-col gap-2">
          <span className="text-micro font-medium text-fg-tertiary">People</span>
          {people.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {people.map((p) => chip(p, () => setPeople(people.filter((x) => x.id !== p.id))))}
            </div>
          )}
          <RecordPicker
            kinds={['contact']}
            placeholder="Add a person…"
            exclude={people.map((p) => p.id)}
            filter={(r) => (r.data as { kind?: string }).kind === 'person'}
            onPick={(o) => setPeople([...people, { id: o.id, name: o.label }])}
          />
        </section>
        <section className="flex flex-col gap-2">
          <span className="text-micro font-medium text-fg-tertiary">Channels (their members)</span>
          {channels.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {channels.map((c) => chip(c, () => setChannels(channels.filter((x) => x.id !== c.id))))}
            </div>
          )}
          <RecordPicker
            kinds={['channel']}
            placeholder="Add a channel…"
            exclude={channels.map((c) => c.id)}
            filter={(r) => (r.data as { dm?: boolean }).dm !== true}
            onPick={(o) => setChannels([...channels, { id: o.id, name: `#${o.label}` }])}
          />
        </section>
        <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
          <span className="flex items-center gap-2">
            <Building2 className="size-4 text-fg-tertiary" />
            <span>
              <label htmlFor={companyId} className="block text-mini">
                Everyone signed in
              </label>
              <span className="block text-micro text-fg-tertiary">The whole company can open it by link.</span>
            </span>
          </span>
          <Switch id={companyId} checked={company} onCheckedChange={setCompany} aria-label="Everyone signed in" />
        </div>
        {pub.enabled && (
          <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2" data-testid="public-link">
            <span className="flex min-w-0 items-center gap-2">
              <Globe className="size-4 shrink-0 text-fg-tertiary" />
              <span className="min-w-0">
                <span className="block text-mini">Public link</span>
                <span className="block truncate text-micro text-fg-tertiary">
                  {pub.approvedAt
                    ? (pub.url ?? 'Anyone with the link can open it')
                    : pub.requestedAt
                      ? `Asked ${timeAgo(pub.requestedAt)} ago: an admin approves it`
                      : 'Opens without signing in, once an admin approves it'}
                </span>
              </span>
            </span>
            {pub.approvedAt ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => publicAction('revoke')}>
                Turn off
              </Button>
            ) : artifact.canApprovePublic ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => publicAction('approve')}>
                Approve
              </Button>
            ) : pub.requestedAt ? null : (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => publicAction('request')}>
                Ask an admin
              </Button>
            )}
          </div>
        )}
        <DialogFooter className="border-t pt-4">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** One artifact as a card: what chat messages that link to one show, and the session's list. */
export function ArtifactCard({ artifact, footer }: { artifact: ArtifactSummary; footer?: ReactNode }) {
  return (
    <Link
      to={`/a/${artifact.id}`}
      className="flex max-w-md items-start gap-3 rounded-lg border bg-level-1 px-3 py-2 transition-quick hover:border-[var(--fg-quaternary)]"
      data-testid="artifact-card"
    >
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-tint">
        <ArtifactIcon kind={artifact.kind} className="text-[#828fff]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-mini font-medium text-foreground">{artifact.title}</span>
        {artifact.description && <span className="line-clamp-2 block text-micro text-fg-tertiary">{artifact.description}</span>}
        <span className="mt-0.5 flex min-w-0 items-center gap-2 text-micro text-fg-quaternary">
          <span className="truncate">
            {artifact.ownerName} · v{artifact.version} · {timeAgo(artifact.updatedAt)} ago
          </span>
          <AccessLabel access={artifact.access} />
        </span>
        {footer}
      </span>
    </Link>
  )
}

/**
 * Preview cards for the artifact links in a chat message (`…/a/art_…`), the ones you may see. Without the API (a
 * message rendered on its own) or for an artifact you may not open, nothing: the link stays a link.
 */
export function ArtifactLinkCards({ text }: { text: string }) {
  const api = useOptionalApi()
  const ids = artifactLinksIn(text).slice(0, 3)
  const key = ids.join(',')
  const [items, setItems] = useState<ArtifactSummary[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the joined ids
  useEffect(() => {
    if (!api || !ids.length) return
    let live = true
    Promise.all(ids.map((id) => api.artifact(id).catch(() => null))).then((xs) => {
      if (live) setItems(xs.filter((x): x is ArtifactDetail => !!x))
    })
    return () => {
      live = false
    }
  }, [api, key])
  if (!items.length) return null
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-testid="artifact-link-cards">
      {items.map((a) => (
        <ArtifactCard key={a.id} artifact={a} />
      ))}
    </div>
  )
}

/** What a session published, on its page. */
export function SessionArtifacts({ sessionId }: { sessionId: string }) {
  const { data } = useLoad((api) => api.listArtifacts({ sessionId }), [sessionId])
  if (!data?.length) return null
  return (
    <div className="flex flex-col gap-1.5" data-testid="session-artifacts">
      <span className="text-micro font-medium text-fg-tertiary">Artifacts</span>
      {data.map((a) => (
        <ArtifactCard key={a.id} artifact={a} />
      ))}
    </div>
  )
}

/** "Updated 3 hours ago", with the exact time on hover. */
export function Updated({ iso }: { iso: string }) {
  return (
    <span className="shrink-0 text-micro text-fg-quaternary tabular-nums" title={formatDateTime(iso)}>
      {timeAgo(iso)}
    </span>
  )
}
