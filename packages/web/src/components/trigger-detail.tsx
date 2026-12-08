import type { TriggerFlow, TriggerFlowTrigger, TriggerStats } from '@mp/api'
import { ChevronLeft, ChevronRight, ExternalLink, GitFork, Pencil, Radio, Workflow, X, Zap } from 'lucide-react'
import { Bar, BarChart, XAxis, YAxis } from 'recharts'
import { useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { EmptyState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { EventName, SourceName, TermLabel } from '@/components/term.tsx'
import { Button } from '@/components/ui/button.tsx'
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { formatDateTime, formatNumber, timeAgo } from '@/lib/format.ts'
import { eventTitle } from '@/lib/routing.ts'
import { bucketLabel, describeFilters, RANGES } from '@/lib/trigger-explore.ts'
import { useEmployees } from '@/lib/employees.tsx'
import { cn } from '@/lib/utils.ts'

/** Recent matched events shown per page in the panel. */
export const DETAIL_PAGE = 10

const chart: ChartConfig = { fires: { label: 'Fires', color: 'var(--chart-1)' } }

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-2 py-1 text-mini">
      <span className="text-micro text-fg-tertiary">{label}</span>
      <span className="min-w-0 text-fg-secondary">{children}</span>
    </div>
  )
}

/**
 * The selected trigger: its rule in words, its context, fires over the range, and the events it matched (paged,
 * each to its lineage). Admins switch it on and off here, and edit it as a record.
 */
export function TriggerDetail({
  stat,
  flow,
  since,
  onClose,
  onChanged,
}: {
  stat: TriggerStats
  flow: TriggerFlow | undefined
  /** The range's start, for the events list. */
  since: string
  onClose(): void
  onChanged(): void
}) {
  const api = useApi()
  const { can } = useAuth()
  const t = stat.trigger
  const [page, onPage] = useState(0)
  const d = t.data
  const perf: TriggerFlowTrigger | undefined = flow?.triggers.find((x) => x.triggerId === t.id)
  const events = useLoad(
    (a) => a.listEvents({ triggerId: t.id, since, limit: DETAIL_PAGE, offset: page * DETAIL_PAGE }),
    [t.id, since, page],
  )
  const filters = describeFilters(d.filters)
  const { employees } = useEmployees()
  const intake = !!stat.context && employees.some((e) => e.data.routerSessionId === stat.context!.id)
  const rangeLabel = RANGES.find((r) => r.key === flow?.range)?.label ?? ''
  const points = (flow?.buckets ?? []).map((b, i) => ({ t: b, fires: perf?.series[i] ?? 0 }))
  const total = events.data?.total ?? 0
  const pages = Math.ceil(total / DETAIL_PAGE)

  const toggle = async (on: boolean) => {
    try {
      await api.updateRecord('trigger', t.id, { enabled: on }, t.version)
      toast(`${d.name} ${on ? 'enabled' : 'disabled'}`)
      onChanged()
    } catch (e) {
      toast(`Couldn't change ${d.name}`, { description: e instanceof Error ? e.message : String(e) })
    }
  }

  return (
    <div className="flex min-h-0 flex-col" data-testid="trigger-detail" data-assistant-target="trigger-detail">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
        <Zap className={cn('size-4 shrink-0', d.enabled ? 'text-[var(--yellow)]' : 'text-fg-quaternary')} />
        <h2 className="min-w-0 flex-1 truncate font-medium text-foreground">{d.name}</h2>
        {can('admin') && (
          <Button size="icon-sm" variant="ghost" asChild aria-label="Edit trigger">
            <Link to={`/records/trigger/${t.id}`}>
              <Pencil />
            </Link>
          </Button>
        )}
        <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        <div className="mb-4 flex items-center gap-2 rounded-lg border bg-card px-3 py-2">
          <span className="text-mini text-fg-secondary">{d.enabled ? 'Enabled' : 'Disabled'}</span>
          <span className="text-micro text-fg-quaternary">
            {d.enabled ? '· new matching events start work' : '· matching events go nowhere through it'}
          </span>
          {can('admin') && (
            <Switch className="ml-auto" checked={d.enabled} aria-label={`Enable ${d.name}`} onCheckedChange={toggle} />
          )}
        </div>

        <SectionTitle className="mb-1">Rule</SectionTitle>
        <div className="mb-4" data-testid="trigger-rule">
          <Fact label="When">
            <SourceName source={d.source} /> <span className="text-fg-tertiary">·</span> <EventName type={d.type} />
          </Fact>
          <Fact label="Only if">
            {filters.length ? (
              <ul className="flex flex-col">
                {filters.map((f) => (
                  <li key={f} className="font-mono text-micro">
                    {f}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-fg-tertiary">every such event</span>
            )}
          </Fact>
          <Fact label="Then">
            {intake ? (
              <TermLabel concept="intake">
                <Workflow className="size-3.5 text-fg-tertiary" /> the employee decides (its intake)
              </TermLabel>
            ) : d.fork ? (
              <TermLabel concept="fork">
                <GitFork className="size-3.5 text-fg-tertiary" /> a separate session for each event
              </TermLabel>
            ) : (
              <TermLabel concept="ongoing">
                <Workflow className="size-3.5 text-fg-tertiary" /> runs in one ongoing session
              </TermLabel>
            )}
          </Fact>
          <Fact label={d.fork ? 'Starts from' : 'Session'}>
            {stat.context ? (
              <Link to={`/sessions/${stat.context.id}`} className="inline-flex max-w-full items-center gap-1 hover:underline">
                <span className="truncate">{stat.context.title}</span>
                <ExternalLink className="size-3 shrink-0 text-fg-quaternary" />
              </Link>
            ) : (
              <span className="text-fg-tertiary">none</span>
            )}
          </Fact>
          <Fact label="Employee">
            <span className="inline-flex items-center gap-1.5">
              <EmployeeAvatar name={stat.employee.name} className="size-4" />
              {stat.employee.name}
            </span>
          </Fact>
          <Fact label="All time">
            {formatNumber(stat.fires)} fires{stat.lastFiredAt && `, last ${timeAgo(stat.lastFiredAt)} ago`}
          </Fact>
        </div>

        <SectionTitle className="mb-1">
          Fires · {formatNumber(perf?.fires ?? 0)} in {rangeLabel}
        </SectionTitle>
        <div className="mb-4 rounded-lg border bg-card p-2" data-testid="trigger-fires-chart">
          {perf?.fires ? (
            <ChartContainer config={chart} className="aspect-auto h-[96px] w-full">
              <BarChart data={points} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                <XAxis dataKey="t" hide />
                <YAxis hide allowDecimals={false} />
                <ChartTooltip
                  cursor={{ fill: 'var(--accent)' }}
                  content={
                    <ChartTooltipContent
                      labelFormatter={(_, p) => bucketLabel(String(p?.[0]?.payload?.t ?? ''), flow!.interval)}
                    />
                  }
                />
                <Bar dataKey="fires" fill="var(--color-fires)" radius={1} isAnimationActive={false} />
              </BarChart>
            </ChartContainer>
          ) : (
            <p className="py-6 text-center text-micro text-fg-tertiary">It didn't fire in this range.</p>
          )}
        </div>

        <SectionTitle
          className="mb-1"
          actions={
            pages > 1 && (
              <span className="flex items-center gap-1">
                <span className="tabular-nums">
                  {page + 1}/{pages}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Newer events"
                  disabled={page === 0}
                  onClick={() => onPage(page - 1)}
                >
                  <ChevronLeft />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Older events"
                  disabled={page + 1 >= pages}
                  onClick={() => onPage(page + 1)}
                >
                  <ChevronRight />
                </Button>
              </span>
            )
          }
        >
          Matched events · {formatNumber(total)}
        </SectionTitle>
        <div data-testid="trigger-events">
          {!events.data ? (
            <LoadingRows rows={3} />
          ) : events.data.items.length === 0 ? (
            <EmptyState text="No event fired it in this range." className="py-6" />
          ) : (
            events.data.items.map((e) => (
              <Link
                key={e.id}
                to={`/lineage/${e.id}`}
                className="flex h-8 items-center gap-2 rounded-md px-1 text-mini hover:bg-secondary"
                title={formatDateTime(e.data.receivedAt)}
              >
                <Radio className="size-3.5 shrink-0 text-fg-tertiary" />
                <span className="min-w-0 truncate text-fg-secondary">{eventTitle(e) ?? e.data.subject?.ref ?? e.data.type}</span>
                <span className="ml-auto shrink-0 text-micro text-fg-quaternary">{timeAgo(e.data.receivedAt)}</span>
              </Link>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
