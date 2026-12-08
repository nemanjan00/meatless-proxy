import type {
  ActivityCounts,
  ActivityEmployee,
  ActivityPerson,
  ActivityProject,
  ActivityRange,
  ActivitySource,
  UsageSeries,
} from '@mp/api'
import { type ReactNode, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { FeedbackActivity } from '@/components/feedback.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { AssistantMark, PersonAvatar } from '@/components/people.tsx'
import { RunCosts } from '@/components/run-costs.tsx'
import { ResponseTimesSection } from '@/components/response-times.tsx'
import { BreakdownBars, UsageArea } from '@/components/usage-charts.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { formatCost, formatMs, formatNumber, formatTokens, timeAgo } from '@/lib/format.ts'
import { fillSeries } from '@/lib/usage-series.ts'

/**
 * Usage → Activity (admins): who asks the employees for work, how much each employee and project
 * gets, and where the work comes from, over a period. Data from `GET /api/usage/activity`.
 */

export const ACTIVITY_RANGES: { key: ActivityRange; label: string; hours: number }[] = [
  { key: '24h', label: '24 hours', hours: 24 },
  { key: '7d', label: '7 days', hours: 24 * 7 },
  { key: '30d', label: '30 days', hours: 24 * 30 },
  { key: '90d', label: '90 days', hours: 24 * 90 },
]

/** Rows shown before "Show all". */
export const TOP_N = 10

const count = (n: number) => formatNumber(n)

/** Chart series keys become CSS variable names (`--color-<key>`): source keys like `cause:fork` can't be. */
function safeSeries(series: UsageSeries): UsageSeries {
  const keys = series.keys.map((k, i) => ({ from: k.key, key: `s${i}`, label: k.label }))
  return {
    ...series,
    keys: keys.map(({ key, label }) => ({ key, label })),
    points: series.points.map((p) => {
      const out: UsageSeries['points'][number] = { t: p.t }
      for (const k of keys) out[k.key] = Number(p[k.from] ?? 0)
      return out
    }),
  }
}

/** The columns every table shares: runs, sessions, model calls, tokens, cost and when last active. */
function countColumns<T extends ActivityCounts>(opts: { steps?: boolean; active?: boolean } = {}): DataColumn<T>[] {
  return [
    { id: 'runs', header: 'Runs', value: (r) => r.runs, cell: (r) => count(r.runs), align: 'right', className: 'w-20' },
    {
      id: 'sessions',
      header: 'Sessions',
      value: (r) => r.sessions,
      cell: (r) => count(r.sessions),
      align: 'right',
      className: 'w-20',
    },
    ...(opts.steps
      ? [
          {
            id: 'steps',
            header: 'Model calls',
            value: (r: T) => r.steps,
            cell: (r: T) => count(r.steps),
            align: 'right' as const,
            className: 'w-24',
          },
        ]
      : []),
    ...(opts.active
      ? [
          {
            id: 'active',
            header: 'Active',
            value: (r: T) => r.activeMs,
            cell: (r: T) => formatMs(r.activeMs),
            align: 'right' as const,
            className: 'w-24',
          },
        ]
      : []),
    {
      id: 'tokens',
      header: 'Tokens',
      value: (r) => r.tokens,
      cell: (r) => formatTokens(r.tokens),
      align: 'right',
      className: 'w-20',
    },
    {
      id: 'cost',
      header: 'Cost',
      value: (r) => r.costUsd,
      cell: (r) => (r.costUsd || !r.tokens ? formatCost(r.costUsd) : '—'),
      align: 'right',
      className: 'w-20',
    },
    {
      id: 'last',
      header: 'Last active',
      value: (r) => r.lastActive ?? '',
      cell: (r) => <span className="text-fg-tertiary">{timeAgo(r.lastActive)}</span>,
      align: 'right',
      className: 'w-24',
    },
  ]
}

/** What the rows past the top add up to, as one line. */
function restLine(rows: ActivityCounts[], noun: string): string {
  const runs = rows.reduce((n, r) => n + r.runs, 0)
  const tokens = rows.reduce((n, r) => n + r.tokens, 0)
  return `${rows.length} more ${noun}: ${count(runs)} runs, ${formatTokens(tokens)} tokens`
}

/** A sortable table of the top `TOP_N` rows (by traffic, as the API orders them), with the rest behind "Show all". */
function TopTable<T extends ActivityCounts>({
  title,
  noun,
  rows,
  columns,
  rowKey,
  onRowClick,
  testId,
}: {
  title: string
  noun: string
  rows: T[]
  columns: DataColumn<T>[]
  rowKey: (r: T) => string
  onRowClick?: (r: T) => void
  testId: string
}) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, TOP_N)
  const rest = rows.slice(TOP_N)
  return (
    <section data-testid={testId}>
      <SectionTitle
        className="mb-2"
        actions={
          rest.length > 0 && (
            <button type="button" className="text-fg-tertiary hover:text-foreground" onClick={() => setAll(!all)}>
              {all ? `Show top ${TOP_N}` : `Show all ${rows.length}`}
            </button>
          )
        }
      >
        {title}
      </SectionTitle>
      <div className="rounded-xl border bg-card px-2">
        {rows.length ? (
          <>
            <DataTable
              rows={shown}
              columns={columns}
              rowKey={rowKey}
              initialSort={[{ id: 'runs', desc: true }]}
              onRowClick={onRowClick}
            />
            {!all && rest.length > 0 && (
              <div className="border-t px-2 py-2 text-micro text-fg-tertiary" data-testid={`${testId}-rest`}>
                {restLine(rest, noun)}
              </div>
            )}
          </>
        ) : (
          <EmptyState text={`No ${noun} in this period.`} className="py-8" />
        )}
      </div>
    </section>
  )
}

function Tile({ label, value, sub }: { label: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-micro text-fg-tertiary">{label}</div>
      <div className="mt-0.5 text-title2 font-semibold tabular-nums">{value}</div>
      <div className="text-micro text-fg-quaternary">{sub}</div>
    </div>
  )
}

export function ActivityView({ range }: { range: (typeof ACTIVITY_RANGES)[number] }) {
  const navigate = useNavigate()
  const data = useLoad((api) => api.usageActivity(range.key), [range.key])
  useLiveReload(['now'], data.reload, ['run.state'], 5000)
  const a = data.data

  const sourceLabels = useMemo(() => new Map((a?.sources ?? []).map((s) => [s.key, s.label])), [a])
  const people = useMemo<DataColumn<ActivityPerson>[]>(
    () => [
      {
        id: 'name',
        header: 'Person',
        value: (r) => r.name,
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-2">
            <PersonAvatar name={r.name} contactId={r.contactId} className="size-5 shrink-0" />
            <span className="truncate text-foreground">{r.name}</span>
          </span>
        ),
      },
      ...countColumns<ActivityPerson>().slice(0, 2),
      {
        id: 'employees',
        header: 'Employees',
        value: (r) => r.employees,
        cell: (r) => count(r.employees),
        align: 'right',
        className: 'w-24',
      },
      { id: 'events', header: 'Events', value: (r) => r.events, cell: (r) => count(r.events), align: 'right', className: 'w-20' },
      ...countColumns<ActivityPerson>().slice(2),
    ],
    [],
  )
  const employees = useMemo<DataColumn<ActivityEmployee>[]>(
    () => [
      {
        id: 'name',
        header: 'Employee',
        value: (r) => r.name,
        cell: (r) => (
          <span className="flex min-w-0 flex-col">
            <span className="flex min-w-0 items-center gap-1.5 text-foreground">
              {r.assistant && <AssistantMark className="size-4" title="The dashboard assistant" />}
              <span className="truncate">{r.name}</span>
            </span>
            <span className="truncate text-micro text-fg-tertiary">
              {Object.entries(r.bySource)
                .sort((x, y) => y[1] - x[1])
                .slice(0, 3)
                .map(([k, n]) => `${sourceLabels.get(k) ?? k} ${count(n)}`)
                .join(' · ')}
            </span>
          </span>
        ),
      },
      ...countColumns<ActivityEmployee>({ steps: true, active: true }).slice(0, 2),
      { id: 'people', header: 'People', value: (r) => r.people, cell: (r) => count(r.people), align: 'right', className: 'w-20' },
      ...countColumns<ActivityEmployee>({ steps: true, active: true }).slice(2),
    ],
    [sourceLabels],
  )
  const projects = useMemo<DataColumn<ActivityProject>[]>(
    () => [
      {
        id: 'name',
        header: 'Project',
        value: (r) => r.name,
        cell: (r) => <span className="truncate text-foreground">{r.name}</span>,
      },
      ...countColumns<ActivityProject>().slice(0, 2),
      { id: 'people', header: 'People', value: (r) => r.people, cell: (r) => count(r.people), align: 'right', className: 'w-20' },
      ...countColumns<ActivityProject>().slice(2),
    ],
    [],
  )
  const sources = useMemo<DataColumn<ActivitySource>[]>(
    () => [
      {
        id: 'name',
        header: 'Source',
        value: (r) => r.label,
        cell: (r) => <span className={r.key.startsWith('cause:') ? 'text-fg-secondary' : 'font-mono text-micro'}>{r.label}</span>,
      },
      { id: 'runs', header: 'Runs', value: (r) => r.runs, cell: (r) => count(r.runs), align: 'right', className: 'w-20' },
      {
        id: 'sessions',
        header: 'Sessions',
        value: (r) => r.sessions,
        cell: (r) => count(r.sessions),
        align: 'right',
        className: 'w-20',
      },
      { id: 'people', header: 'People', value: (r) => r.people, cell: (r) => count(r.people), align: 'right', className: 'w-20' },
      { id: 'events', header: 'Events', value: (r) => r.events, cell: (r) => count(r.events), align: 'right', className: 'w-20' },
    ],
    [],
  )

  const series = useMemo(() => (a ? safeSeries(fillSeries(a.series, Date.parse(a.since), Date.parse(a.until))) : undefined), [a])

  if (data.error && !a) return <ErrorState error={data.error} retry={data.reload} />
  if (!a || !series) return <LoadingRows />
  const t = a.totals
  return (
    <div className="flex flex-col gap-8 px-6 py-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="activity-totals">
        <Tile label="Runs" value={count(t.runs)} sub={`in ${count(t.sessions)} sessions`} />
        <Tile label="People" value={count(t.people)} sub={`asked for work · ${count(t.events)} events received`} />
        <Tile label="Model calls" value={count(t.steps)} sub={`${formatMs(t.activeMs)} of work`} />
        <Tile
          label="Tokens"
          value={formatTokens(t.tokens)}
          sub={t.costUsd || !t.tokens ? `${formatCost(t.costUsd)} · ${range.label}` : range.label}
        />
      </div>
      <section>
        <SectionTitle className="mb-2">Runs over time, by source</SectionTitle>
        <div className="rounded-xl border bg-card p-3">
          <UsageArea series={series} height={240} empty="No runs in this range." format={count} />
        </div>
      </section>
      <div className="grid gap-6 lg:grid-cols-2">
        <section>
          <SectionTitle className="mb-2">Runs by source</SectionTitle>
          <div className="rounded-xl border bg-card p-3">
            <BreakdownBars
              rows={a.sources.filter((s) => s.runs).map((s) => ({ key: s.key, label: s.label, total: s.runs }))}
              label="Runs"
              format={count}
            />
          </div>
        </section>
        <section>
          <SectionTitle className="mb-2">Runs by employee</SectionTitle>
          <div className="rounded-xl border bg-card p-3">
            <BreakdownBars
              rows={a.employees.map((e) => ({ key: e.employeeId, label: e.name, total: e.runs }))}
              label="Runs"
              format={count}
            />
          </div>
        </section>
      </div>
      <TopTable
        title="People"
        noun="people"
        testId="activity-people"
        rows={a.people}
        columns={people}
        rowKey={(r) => r.contactId}
        onRowClick={(r) => navigate(`/contacts/${r.contactId}`)}
      />
      <TopTable
        title="Employees"
        noun="employees"
        testId="activity-employees"
        rows={a.employees}
        columns={employees}
        rowKey={(r) => r.employeeId}
        // The dashboard assistant has no employee page.
        onRowClick={(r) => {
          if (!r.assistant) navigate(`/employees/${r.employeeId}`)
        }}
      />
      <TopTable
        title="Projects"
        noun="projects"
        testId="activity-projects"
        rows={a.projects}
        columns={projects}
        rowKey={(r) => r.projectId}
        onRowClick={(r) => navigate(`/projects/${r.projectId}`)}
      />
      <RunCosts data={a.runCosts} />
      <ResponseTimesSection range={range.key} />
      <FeedbackActivity range={range.key} />
      <section data-testid="activity-sources">
        <SectionTitle className="mb-2">Sources</SectionTitle>
        <div className="rounded-xl border bg-card px-2">
          {a.sources.length ? (
            <DataTable rows={a.sources} columns={sources} rowKey={(r) => r.key} initialSort={[{ id: 'runs', desc: true }]} />
          ) : (
            <EmptyState text="Nothing came in this period." className="py-8" />
          )}
        </div>
      </section>
    </div>
  )
}
