import type { ArtifactDetail } from '@mp/api'
import { Download, ExternalLink, LayoutGrid, Share2, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import {
  AccessLabel,
  ArtifactDataSection,
  ArtifactFrame,
  ArtifactIcon,
  ArtifactThumb,
  CapabilityChips,
  KindBadge,
  ShareDialog,
  Updated,
  useArtifactActions,
} from '@/components/artifacts.tsx'
import { CopyButton } from '@/components/copy.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { Page, SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { formatDateTime, pluralize } from '@/lib/format.ts'

const ALL = 'all'
/** How often the artifact page checks for a new version. */
const ARTIFACT_POLL_MS = 20_000

const human = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`

/** Artifacts: every page, report and file the employees published that you may open, newest first. */
export function ArtifactsPage() {
  const [q, setQ] = useState('')
  const [owner, setOwner] = useState(ALL)
  const { data, error, loading, reload } = useLoad((api) => api.listArtifacts(), [])
  const owners = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of data ?? []) m.set(a.ownerEmployeeId, a.ownerName)
    return [...m].sort((a, b) => a[1].localeCompare(b[1]))
  }, [data])
  const shown = (data ?? []).filter(
    (a) =>
      (owner === ALL || a.ownerEmployeeId === owner) &&
      (!q.trim() || `${a.title} ${a.description ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())),
  )
  return (
    <Page
      title="Artifacts"
      icon={<LayoutGrid />}
      filters={
        <>
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by title…"
            className="h-7 w-56 text-mini"
            aria-label="Filter artifacts"
          />
          {owners.length > 1 && (
            <Select value={owner} onValueChange={setOwner}>
              <SelectTrigger size="sm" className="h-7 w-44 text-mini" aria-label="Employee">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All employees</SelectItem>
                {owners.map(([id, name]) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <span className="ml-auto text-micro text-fg-quaternary">{data ? pluralize(shown.length, 'artifact') : ''}</span>
        </>
      }
    >
      {loading && !data ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : !shown.length ? (
        <EmptyState
          text={
            data?.length
              ? 'Nothing matches.'
              : 'No artifacts yet. Ask an employee for a report or a dashboard and it publishes one here.'
          }
        />
      ) : (
        <ul
          className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 sm:px-6 lg:grid-cols-3 2xl:grid-cols-4"
          data-testid="artifact-list"
        >
          {shown.map((a) => (
            <li key={a.id} className="min-w-0">
              <Link
                to={`/a/${a.id}`}
                className="group flex h-full flex-col overflow-hidden rounded-xl border bg-level-1 transition-quick hover:border-[var(--fg-quaternary)]"
                data-testid="artifact-row"
              >
                <span className="relative block border-b">
                  <ArtifactThumb kind={a.kind} id={a.id} src={a.thumbnailUrl} />
                  <KindBadge kind={a.kind} className="absolute top-2 left-2" />
                  <span className="absolute top-2 right-2 rounded-sm bg-level-1/80 px-1 text-tiny text-fg-tertiary">
                    v{a.version}
                  </span>
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5">
                  <span className="truncate text-mini font-medium text-foreground">{a.title}</span>
                  {a.description && <span className="line-clamp-2 text-micro text-fg-tertiary">{a.description}</span>}
                  <span className="mt-auto flex min-w-0 items-center gap-2 pt-1 text-micro text-fg-tertiary">
                    <EmployeeAvatar name={a.ownerName} id={a.ownerEmployeeId} className="size-4" />
                    <span className="min-w-0 truncate">{a.ownerName}</span>
                    <AccessLabel access={a.access} className="ml-auto max-w-40" />
                    <Updated iso={a.updatedAt} />
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Page>
  )
}

/** One artifact (`/a/:id`, the link employees post): the page in a sandboxed frame, its versions, and who sees it. */
export function ArtifactPage() {
  const { id = '' } = useParams()
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useAuth()
  const { data, error, loading, reload, setData } = useLoad((a) => a.artifact(id), [id])
  const [version, setVersion] = useState<number | undefined>(undefined)
  const [sharing, setSharing] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: another artifact starts at its latest version
  useEffect(() => setVersion(undefined), [id])
  // A version published while you look at it: checked every 20 s while the page is visible (the frame then reloads).
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, ARTIFACT_POLL_MS)
    return () => clearInterval(t)
  }, [reload])
  const shownVersion = version ?? data?.version
  const actions = useArtifactActions(id, version)

  if (loading && !data)
    return (
      <Page title="Artifact">
        <LoadingRows />
      </Page>
    )
  if (error || !data)
    return (
      <Page title="Artifact">
        {(error as { status?: number } | undefined)?.status === 404 ? (
          <EmptyState
            text="This artifact doesn't exist, or it isn't shared with you."
            action={<Link to="/artifacts">All artifacts</Link>}
          />
        ) : (
          <ErrorState error={error ?? new Error('not found')} retry={reload} />
        )}
      </Page>
    )
  const a: ArtifactDetail = data
  const v = a.versions.find((x) => x.version === shownVersion) ?? a.versions[0]
  const remove = async () => {
    if (!window.confirm(`Delete “${a.title}” and all its versions? Its link stops working.`)) return
    try {
      await api.deleteArtifact(a.id)
      toast('Deleted')
      navigate('/artifacts')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <Page
      title={a.title}
      icon={<ArtifactIcon kind={a.kind} />}
      actions={
        <>
          {a.versions.length > 1 && (
            <Select
              value={String(shownVersion)}
              onValueChange={(x) => setVersion(Number(x) === a.version ? undefined : Number(x))}
            >
              <SelectTrigger size="sm" className="h-7 w-32 text-mini" aria-label="Version">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {a.versions.map((x) => (
                  <SelectItem key={x.version} value={String(x.version)}>
                    v{x.version}
                    {x.version === a.version ? ' (latest)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {a.canManage && (
            <Button size="sm" variant="secondary" onClick={() => setSharing(true)}>
              <Share2 /> Share
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={actions.openTab} disabled={!a.viewable} aria-label="Open in new tab">
            <ExternalLink /> Open
          </Button>
          <Button size="sm" variant="ghost" onClick={actions.download} disabled={!a.viewable} aria-label="Download">
            <Download />
          </Button>
        </>
      }
      className="flex flex-col lg:flex-row"
    >
      <div className="flex min-h-[60svh] min-w-0 flex-1 flex-col p-3">
        <ArtifactFrame artifact={a} {...(version ? { version } : {})} latest={a.version} className="min-h-0 w-full flex-1" />
      </div>
      <aside
        className="flex w-full shrink-0 flex-col gap-4 border-t px-4 py-4 lg:w-[280px] lg:border-t-0 lg:border-l"
        data-testid="artifact-properties"
      >
        <span className="flex flex-wrap items-center gap-1.5">
          <KindBadge kind={a.kind} />
          <CapabilityChips capabilities={a.capabilities} />
        </span>
        {a.description && <p className="text-mini text-fg-secondary">{a.description}</p>}
        <dl className="grid grid-cols-[88px_1fr] gap-x-2 gap-y-1.5 text-mini">
          <dt className="text-fg-tertiary">Made by</dt>
          <dd className="flex min-w-0 items-center gap-1.5">
            <EmployeeAvatar name={a.ownerName} id={a.ownerEmployeeId} className="size-4" />
            <span className="truncate">{a.ownerName}</span>
          </dd>
          {a.requesterName && (
            <>
              <dt className="text-fg-tertiary">For</dt>
              <dd className="truncate">{a.requesterName}</dd>
            </>
          )}
          <dt className="text-fg-tertiary">Who sees it</dt>
          <dd className="min-w-0">
            <AccessLabel access={a.access} />
          </dd>
          <dt className="text-fg-tertiary">Updated</dt>
          <dd title={formatDateTime(a.updatedAt)}>{formatDateTime(a.updatedAt)}</dd>
          {v && (
            <>
              <dt className="text-fg-tertiary">Version</dt>
              <dd>
                v{v.version} · {pluralize(v.files.length, 'file')} · {human(v.size)}
              </dd>
            </>
          )}
          {a.sessionId && (
            <>
              <dt className="text-fg-tertiary">Session</dt>
              <dd className="truncate">
                <Link to={`/sessions/${a.sessionId}`} className="text-[#828fff] hover:underline">
                  The session that made it
                </Link>
              </dd>
            </>
          )}
        </dl>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md border bg-level-1 px-2 py-1 font-mono text-micro">
            {absolute(a.link)}
          </code>
          <CopyButton value={absolute(a.link)} label="Copy link" />
        </div>
        {v && v.files.length > 1 && (
          <section className="flex flex-col gap-1">
            <SectionTitle>Files</SectionTitle>
            <ul className="flex flex-col text-micro">
              {v.files.map((f) => (
                <li key={f.path} className="flex items-center gap-2 py-0.5">
                  <span className={f.path === v.entry ? 'truncate text-foreground' : 'truncate text-fg-secondary'}>{f.path}</span>
                  <span className="ml-auto shrink-0 text-fg-quaternary">{human(f.size)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <ArtifactDataSection artifact={a} />
        {a.history.length > 0 && (
          <section className="flex flex-col gap-1" data-testid="sharing-history">
            <SectionTitle>Sharing</SectionTitle>
            <ul className="flex flex-col gap-0.5 text-micro text-fg-tertiary">
              {a.history
                .slice(-8)
                .reverse()
                .map((h) => (
                  <li key={`${h.at}-${h.action}-${h.target?.id ?? ''}`}>
                    <span className="text-fg-secondary">{h.by.name ?? h.by.id}</span> {historyText(h)}
                  </li>
                ))}
            </ul>
          </section>
        )}
        {can('admin') && (
          <Button size="sm" variant="ghost" className="self-start text-destructive" onClick={remove}>
            <Trash2 /> Delete
          </Button>
        )}
      </aside>
      {a.canManage && <ShareDialog artifact={a} open={sharing} onOpenChange={setSharing} onSaved={(next) => setData(next)} />}
    </Page>
  )
}

/** A link as the browser shows it: relative links (no PUBLIC_URL) on this origin. */
const absolute = (link: string) =>
  link.startsWith('/') && typeof window !== 'undefined' ? `${window.location.origin}${link}` : link

function historyText(h: ArtifactDetail['history'][number]): string {
  const t = h.target?.name ?? h.target?.id ?? ''
  switch (h.action) {
    case 'share':
      return `shared it with ${t}`
    case 'unshare':
      return `stopped sharing it with ${t}`
    case 'company':
      return 'shared it with everyone'
    case 'uncompany':
      return 'stopped sharing it with everyone'
    case 'public_requested':
      return 'asked for a public link'
    case 'public_approved':
      return 'approved a public link'
    case 'public_revoked':
      return 'turned the public link off'
  }
}
