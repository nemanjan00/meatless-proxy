import type { AppListQuery, AppStatusView, AppSummary } from '@mp/api'
import { CircleDashed, CircleDot, CirclePause, CircleX, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { useLoad } from '@/lib/api.tsx'
import { timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/** An app's status in Linear's status language: a small coloured icon and a word (docs/stylebook.md). */
const STATUS: Record<AppStatusView, { label: string; icon: ReactNode; className: string }> = {
  running: { label: 'Running', icon: <CircleDot />, className: 'text-[#27a644]' },
  starting: { label: 'Starting', icon: <LoaderCircle className="animate-spin" />, className: 'text-[#f0bf00]' },
  deploying: { label: 'Deploying', icon: <LoaderCircle className="animate-spin" />, className: 'text-[#f0bf00]' },
  sleeping: { label: 'Sleeping', icon: <CirclePause />, className: 'text-[#4ea7fc]' },
  failed: { label: 'Failed', icon: <CircleX />, className: 'text-[#eb5757]' },
  new: { label: 'New', icon: <CircleDashed />, className: 'text-fg-quaternary' },
}

export function AppStatus({ status, className, label = true }: { status: AppStatusView; className?: string; label?: boolean }) {
  const s = STATUS[status] ?? STATUS.new
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-mini', className)} title={s.label}>
      <span className={cn('flex shrink-0 [&_svg]:size-3.5', s.className)}>{s.icon}</span>
      {label && <span className="text-fg-secondary">{s.label}</span>}
    </span>
  )
}

/** The warning an app with nobody to deploy it shows. */
export function NoMaintainers({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1 text-micro text-[#fc7840]', className)} title="No maintainers">
      <TriangleAlert className="size-3.5" /> No maintainers
    </span>
  )
}

/** One row of an app list: status, name and address, who maintains it, when it was last used. */
export function AppRow({ app, compact }: { app: AppSummary; compact?: boolean }) {
  return (
    <li className="min-w-0">
      <Link
        to={`/apps/${app.name}`}
        className={cn(
          'flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2 transition-quick hover:bg-[var(--bg-tertiary)] sm:flex-nowrap',
          compact ? '-mx-2 rounded-md px-2' : 'px-4 sm:px-6',
        )}
        data-testid="app-row"
      >
        <AppStatus status={app.status} label={false} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-mini font-medium text-foreground">{app.name}</span>
          <span className="truncate text-micro text-fg-tertiary">{app.description ?? app.url ?? ''}</span>
        </span>
        <span className="flex min-w-0 items-center gap-2 text-micro text-fg-tertiary">
          {app.maintainers.length ? (
            <span className="max-w-40 truncate">{app.maintainers.map((m) => m.name).join(', ')}</span>
          ) : (
            <NoMaintainers />
          )}
          {app.currentVersion !== undefined && <span className="tabular-nums">v{app.currentVersion}</span>}
          <span className="w-16 text-right text-fg-quaternary">{app.lastRequestAt ? timeAgo(app.lastRequestAt) : '—'}</span>
        </span>
      </Link>
    </li>
  )
}

/** The apps of a person, an employee or a project, for their pages. Nothing when there are none. */
export function AppsSection({ query, title = 'Apps', empty }: { query: AppListQuery; title?: string; empty?: string }) {
  const { data, error, loading, reload } = useLoad((api) => api.listApps(query), [JSON.stringify(query)])
  if (loading && !data) return <LoadingRows rows={2} />
  if (error) return <ErrorState error={error} retry={reload} />
  if (!data?.length) return empty ? <EmptyState text={empty} /> : null
  return (
    <section className="flex flex-col gap-1" data-testid="apps-section">
      <SectionTitle>{title}</SectionTitle>
      <ul className="flex flex-col">
        {data.map((a) => (
          <AppRow key={a.id} app={a} compact />
        ))}
      </ul>
    </section>
  )
}
