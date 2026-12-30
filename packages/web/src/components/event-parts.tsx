import type { ApiEvent, EventOutcome, EventSummary } from '@mp/api'
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CircleDashed,
  CircleOff,
  GitBranch,
  GitMerge,
  Hash,
  LifeBuoy,
  ListTodo,
  type LucideIcon,
  Mail,
  MessagesSquare,
  Radio,
  Send,
  Webhook,
  Workflow,
  Zap,
  MessageCircle,
} from 'lucide-react'
import { AuthorAvatar, EmployeeAvatar } from '@/components/people.tsx'
import { SERIES_COLORS } from '@/components/usage-charts.tsx'
import { eventOutcome } from '@/lib/event-explore.ts'
import { formatNumber } from '@/lib/format.ts'
import { bucketLabel } from '@/lib/trigger-explore.ts'
import { sourceLabel } from '@/lib/glossary.ts'
import { cn } from '@/lib/utils.ts'

/** Building blocks of the Events page: a source's icon, an outcome's icon and words, who sent it, the volume chart. */

const SOURCE_ICONS: [RegExp, LucideIcon][] = [
  [/slack/, Hash],
  [/gitlab/, GitMerge],
  [/github/, GitBranch],
  [/linear/, ListTodo],
  [/telegram/, Send],
  [/whatsapp/, MessageCircle],
  [/zendesk/, LifeBuoy],
  [/mail/, Mail],
  [/^chat$/, MessagesSquare],
  [/^(schedule|timer)$/, CalendarClock],
  [/webhook/, Webhook],
  [/^run$/, Workflow],
]

/** A source in words (`mcp:slack` → Slack), from the shared glossary. */
export { sourceLabel }

export function SourceIcon({ source, className }: { source: string; className?: string }) {
  const Icon = SOURCE_ICONS.find(([re]) => re.test(source))?.[1] ?? Radio
  return <Icon className={cn('size-3.5 shrink-0 text-fg-tertiary', className)} aria-label={sourceLabel(source)} />
}

export const OUTCOME_COLOR: Record<EventOutcome, string> = {
  session: 'var(--chart-1)',
  trigger: 'var(--yellow)',
  unmatched: 'var(--orange)',
  nowhere: 'var(--fg-quaternary)',
  pending: 'var(--status-waiting)',
}

export function OutcomeIcon({ outcome, className }: { outcome: EventOutcome; className?: string }) {
  const cls = cn('size-3.5 shrink-0', className)
  switch (outcome) {
    case 'session':
      return <Workflow className={cn(cls, 'text-[var(--chart-1)]')} aria-label="Handled by a session" />
    case 'trigger':
      return <Zap className={cn(cls, 'text-[var(--yellow)]')} aria-label="Fired a trigger" />
    case 'unmatched':
      return <AlertTriangle className={cn(cls, 'text-[var(--orange)]')} aria-label="Went to intake" />
    case 'nowhere':
      return <CircleOff className={cn(cls, 'text-fg-quaternary')} aria-label="Delivered to nobody" />
    default:
      return <CircleDashed className={cn(cls, 'text-[var(--status-waiting)]')} aria-label="Waiting to be routed" />
  }
}

/** Where an event went, in a row: the employee and session that took it, a router, nobody, or waiting. */
export function OutcomeCell({ e, className }: { e: ApiEvent; className?: string }) {
  const outcome = eventOutcome(e)
  const first = e.data.handledBy?.[0]
  const more = (e.data.handledBy?.length ?? 0) - 1
  if (outcome === 'nowhere' || outcome === 'pending')
    return (
      <span className={cn('flex min-w-0 items-center gap-1.5 text-micro text-fg-quaternary', className)}>
        <OutcomeIcon outcome={outcome} />
        <span className="truncate">{outcome === 'nowhere' ? 'nobody' : 'waiting'}</span>
      </span>
    )
  return (
    <span
      className={cn('flex min-w-0 items-center gap-1.5 text-micro text-fg-tertiary', className)}
      title={first ? `${first.employee?.name ?? ''} · ${first.title}` : undefined}
    >
      <OutcomeIcon outcome={outcome} />
      {first?.employee && <EmployeeAvatar name={first.employee.name} id={first.employee.id} className="size-4" />}
      <span className="truncate">
        {outcome === 'unmatched' ? 'intake' : (first?.title ?? (outcome === 'trigger' ? 'trigger' : 'session'))}
      </span>
      {more > 0 && <span className="shrink-0 text-fg-quaternary">+{more}</span>}
    </span>
  )
}

/** Who sent an event: an avatar and a name (a bot's id, a person's Slack id when the harness doesn't know them). */
export function WhoCell({ e, className }: { e: ApiEvent; className?: string }) {
  const w = e.data.who
  if (!w) return <span className={cn('truncate text-micro text-fg-quaternary', className)}>—</span>
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5 text-micro text-fg-tertiary', className)} title={w.name}>
      {w.type === 'bot' ? (
        <Bot className="size-4 shrink-0 text-fg-quaternary" />
      ) : (
        <AuthorAvatar
          type={w.type === 'unknown' ? 'person' : w.type}
          name={w.name}
          {...(w.type === 'person' && w.id ? { id: w.id } : {})}
          className="size-4"
        />
      )}
      <span className={cn('truncate', w.type === 'unknown' || w.type === 'bot' ? 'font-mono text-fg-quaternary' : '')}>
        {w.name}
      </span>
    </span>
  )
}

/** A thin bar split by outcome, for a group's events. */
export function OutcomeBar({
  outcomes,
  total,
  className,
}: {
  outcomes: Record<EventOutcome, number>
  total: number
  className?: string
}) {
  const parts = (['session', 'trigger', 'unmatched', 'pending', 'nowhere'] as EventOutcome[]).filter((o) => outcomes[o] > 0)
  return (
    <span className={cn('flex h-1 w-full overflow-hidden rounded-full bg-level-3', className)} aria-hidden="true">
      {parts.map((o) => (
        <span key={o} style={{ width: `${(outcomes[o] / Math.max(1, total)) * 100}%`, background: OUTCOME_COLOR[o] }} />
      ))}
    </span>
  )
}

export const seriesColor = (source: string, i: number) =>
  source === 'other' ? 'var(--fg-quaternary)' : SERIES_COLORS[i % SERIES_COLORS.length]!

/**
 * Events per bucket, stacked by source (inline SVG: 168 hours of bars stay light). A bucket is a button: choosing it
 * narrows the list to that hour or day; choosing it again lets go.
 */
export function VolumeChart({
  summary,
  selected,
  onSelect,
  onSource,
}: {
  summary: EventSummary
  /** The chosen bucket's start. */
  selected: string
  onSelect(bucket: string): void
  onSource?(source: string): void
}) {
  const n = summary.buckets.length
  const totals = summary.buckets.map((_, i) => summary.series.reduce((a, s) => a + (s.counts[i] ?? 0), 0))
  const max = Math.max(1, ...totals)
  const W = 10
  const H = 56
  const first = summary.buckets[0]
  const mid = summary.buckets[Math.floor(n / 2)]
  return (
    <div className="flex flex-col gap-1" data-testid="event-volume">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-fg-tertiary">
        <span>Events per {summary.interval} · by source</span>
        <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
          {summary.series.map((s, k) => (
            <button
              key={s.source}
              type="button"
              disabled={s.source === 'other' || !onSource}
              onClick={() => onSource?.(s.source)}
              className="inline-flex items-center gap-1 text-fg-tertiary hover:text-foreground disabled:hover:text-fg-tertiary"
              title={s.source === 'other' ? 'Quieter sources' : `Only ${s.source}`}
            >
              <span className="size-2 rounded-full" style={{ background: seriesColor(s.source, k) }} />
              {sourceLabel(s.source)}
              <span className="tabular-nums text-fg-quaternary">{formatNumber(s.counts.reduce((a, b) => a + b, 0))}</span>
            </button>
          ))}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${n * W} ${H}`}
        preserveAspectRatio="none"
        className="h-14 w-full"
        role="img"
        aria-label={`Events per ${summary.interval}, by source`}
      >
        {summary.buckets.map((b, i) => {
          let y = H
          const on = selected === b
          const dim = !!selected && !on
          return (
            <g key={b} opacity={dim ? 0.35 : 1}>
              {summary.series.map((s, k) => {
                const v = s.counts[i] ?? 0
                if (!v) return null
                const h = Math.max(1.5, (v / max) * (H - 2))
                y -= h
                return <rect key={s.source} x={i * W + 1} y={y} width={W - 2} height={h} fill={seriesColor(s.source, k)} />
              })}
              {!totals[i] && <rect x={i * W + 1} y={H - 1} width={W - 2} height={1} fill="var(--border)" />}
              {/* biome-ignore lint/a11y/useSemanticElements: an SVG bar can't be a <button> */}
              <rect
                x={i * W}
                y={0}
                width={W}
                height={H}
                fill="transparent"
                role="button"
                tabIndex={-1}
                aria-pressed={on}
                aria-label={`${bucketLabel(b, summary.interval)}: ${totals[i]} events`}
                className="cursor-pointer outline-none hover:fill-[var(--accent)]/40"
                onClick={() => onSelect(on ? '' : b)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSelect(on ? '' : b)
                }}
              >
                <title>{`${bucketLabel(b, summary.interval)} · ${formatNumber(totals[i] ?? 0)} events`}</title>
              </rect>
            </g>
          )
        })}
      </svg>
      <div className="flex justify-between text-tiny tabular-nums text-fg-quaternary">
        <span>{first && bucketLabel(first, summary.interval)}</span>
        <span className="max-sm:hidden">{mid && bucketLabel(mid, summary.interval)}</span>
        <span>now</span>
      </div>
    </div>
  )
}
