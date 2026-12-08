import type { AppListQuery, AppStatusView, AppSummary } from '@mp/api'
import { CircleDashed, CircleDot, CirclePause, CircleX, ExternalLink, LoaderCircle, TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { hueFor } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useLoad } from '@/lib/api.tsx'
import { agoPhrase, formatDateTime } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/**
 * An app's status in Linear's status language (docs/stylebook.md): a small coloured icon and a word, and a
 * sentence that says what it means for someone about to open it.
 */
export const APP_STATUS: Record<AppStatusView, { label: string; explain: string; icon: ReactNode; className: string }> = {
  running: { label: 'Running', explain: 'Running: opens right away', icon: <CircleDot />, className: 'text-[#27a644]' },
  starting: {
    label: 'Starting',
    explain: 'Starting: ready in a few seconds',
    icon: <LoaderCircle className="animate-spin" />,
    className: 'text-[var(--status-running)]',
  },
  deploying: {
    label: 'Deploying',
    explain: 'Deploying a new release',
    icon: <LoaderCircle className="animate-spin" />,
    className: 'text-[var(--status-running)]',
  },
  sleeping: {
    label: 'Asleep',
    explain: 'Asleep: wakes up when someone opens it, in a few seconds',
    icon: <CirclePause />,
    className: 'text-[#4ea7fc]',
  },
  failed: { label: 'Failed', explain: 'Not running: its last start failed', icon: <CircleX />, className: 'text-[#eb5757]' },
  new: { label: 'Not deployed', explain: 'Not deployed yet', icon: <CircleDashed />, className: 'text-fg-quaternary' },
}

export function AppStatus({
  status,
  className,
  label = true,
  explain = false,
}: {
  status: AppStatusView
  className?: string
  label?: boolean
  /** The whole sentence ("Asleep: wakes up when…") instead of the word. */
  explain?: boolean
}) {
  const s = APP_STATUS[status] ?? APP_STATUS.new
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5 text-mini', className)} title={s.explain}>
      <span className={cn('flex shrink-0 [&_svg]:size-3.5', s.className)}>{s.icon}</span>
      {label && <span className="truncate text-fg-secondary">{explain ? s.explain : s.label}</span>}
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

/** The app's picture: its screenshot when the server has one (`thumbnailUrl`), else its initial on its colour. */
export function AppIcon({ app, className }: { app: Pick<AppSummary, 'name'> & { thumbnailUrl?: string }; className?: string }) {
  const [broken, setBroken] = useState(false)
  if (app.thumbnailUrl && !broken)
    return (
      <img
        src={app.thumbnailUrl}
        alt=""
        className={cn('size-8 shrink-0 rounded-lg border object-cover object-top', className)}
        onError={() => setBroken(true)}
      />
    )
  return (
    <span
      className={cn(
        'inline-flex size-8 shrink-0 items-center justify-center rounded-lg font-semibold text-white uppercase select-none',
        className,
      )}
      style={{ background: hueFor(app.name) }}
      aria-hidden
    >
      {app.name.replace(/[^a-z0-9]/gi, '').slice(0, 1) || '·'}
    </span>
  )
}

/** The launcher tile's picture: the screenshot filling the frame, or the app's icon on a soft wash of its colour. */
export function AppThumb({ app, className }: { app: AppSummary & { thumbnailUrl?: string }; className?: string }) {
  const [broken, setBroken] = useState(false)
  if (app.thumbnailUrl && !broken)
    return (
      <img
        src={app.thumbnailUrl}
        alt=""
        loading="lazy"
        className={cn('block h-32 w-full bg-level-2 object-cover object-top', className)}
        onError={() => setBroken(true)}
        data-testid="app-thumb"
      />
    )
  const hue = hueFor(app.name)
  return (
    <span
      className={cn('flex h-32 w-full items-center justify-center bg-level-2', className)}
      style={{ backgroundImage: `radial-gradient(circle at 50% 120%, ${hue}33, transparent 70%)` }}
      data-testid="app-thumb"
    >
      <AppIcon app={app} className="size-14 rounded-[14px] text-[26px] shadow-[0_4px_24px_#00000033]" />
    </span>
  )
}

/** Opens an app's address in a new tab; without an address, disabled with the reason as its tooltip. */
export function OpenAppButton({
  app,
  iconOnly,
  size = 'sm',
  variant = 'ghost',
  className,
}: {
  app: Pick<AppSummary, 'name' | 'url'>
  /** Just the ↗ (the label is the tooltip). Default: on phones. */
  iconOnly?: boolean
  size?: 'xs' | 'sm'
  variant?: 'ghost' | 'outline' | 'secondary' | 'default'
  className?: string
}) {
  const mobile = useIsMobile()
  const bare = iconOnly ?? mobile
  const label = `Open ${app.name}`
  if (!app.url)
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button gets no pointer events: the span carries the tooltip. */}
          <span className={cn('inline-flex', className)} data-testid="open-app">
            <Button size={bare ? 'icon-sm' : size} variant={variant} disabled aria-label={label}>
              <ExternalLink />
              {!bare && 'Open'}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>No address yet: this deployment has no apps domain</TooltipContent>
      </Tooltip>
    )
  const button = (
    <Button size={bare ? 'icon-sm' : size} variant={variant} asChild className={className}>
      <a
        href={app.url}
        target="_blank"
        rel="noreferrer"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        data-testid="open-app"
      >
        <ExternalLink />
        {!bare && 'Open'}
      </a>
    </Button>
  )
  if (!bare) return button
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>Open in a new tab</TooltipContent>
    </Tooltip>
  )
}

/** "4m ago", "never": when someone last opened it. */
export function lastUsed(app: Pick<AppSummary, 'lastRequestAt'>): string {
  return app.lastRequestAt ? `used ${agoPhrase(app.lastRequestAt)}` : 'not used yet'
}

/** One row of an app list (a person's, an employee's or a project's page): status, name, what it does, Open ↗. */
export function AppRow({ app, compact }: { app: AppSummary; compact?: boolean }) {
  return (
    <li
      className={cn(
        'flex min-h-11 min-w-0 items-center gap-3 transition-quick hover:bg-[var(--bg-tertiary)]',
        compact ? '-mx-2 rounded-md px-2' : 'px-4 sm:px-6',
      )}
      data-testid="app-row"
    >
      <Link to={`/apps/${app.name}`} className="flex min-w-0 flex-1 items-center gap-3 py-2">
        <AppIcon app={app} className="size-6 rounded-md text-micro" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-mini font-medium text-foreground">{app.name}</span>
            <AppStatus status={app.status} className="text-micro" />
          </span>
          {app.description && <span className="truncate text-micro text-fg-tertiary">{app.description}</span>}
        </span>
        <span
          className="hidden shrink-0 text-micro text-fg-quaternary sm:inline"
          title={app.lastRequestAt ? formatDateTime(app.lastRequestAt) : undefined}
        >
          {lastUsed(app)}
        </span>
      </Link>
      <OpenAppButton app={app} />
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
