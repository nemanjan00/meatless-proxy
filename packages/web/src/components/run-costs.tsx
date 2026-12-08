import type { ActivityRunCost, ActivityRunCosts, ActivityTaskCost, RunCostOutlier, RunCostStats } from '@mp/api'
import { CircleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { AssistantMark, PersonAvatar } from '@/components/people.tsx'
import { formatCost, formatNumber, formatTokens, timeAgo } from '@/lib/format.ts'

/**
 * Usage → Activity's cost per run (admins): tokens and cost per run, average and 95th percentile, per scheduled
 * task, person and employee, with the groups whose runs cost far more than the usual run marked and a short why.
 * Data from `GET /api/usage/activity` (`runCosts`).
 */

/** Rows shown before "Show all". */
const TOP_N = 10

const cost = (r: RunCostStats, usd: number) => (usd || !r.tokens ? formatCost(usd) : '—')

/** The "×9.2" mark of an outlier, and its reasons under the name. */
function Outlier({ o, median }: { o: RunCostOutlier; median: number }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5" data-testid="run-cost-outlier">
      <span className="flex items-center gap-1 text-micro text-[var(--orange)]">
        <CircleAlert className="size-3.5 shrink-0" aria-hidden />
        {o.times}× the usual run ({formatTokens(median)} tokens)
      </span>
      {o.hints.map((h) => (
        <span key={h} className="whitespace-normal text-micro text-fg-tertiary">
          {h}
        </span>
      ))}
    </span>
  )
}

type CostRow = RunCostStats & { outlier?: RunCostOutlier }

/** The per-run columns every table shares. */
function statColumns<T extends CostRow>(): DataColumn<T>[] {
  return [
    { id: 'runs', header: 'Runs', value: (r) => r.runs, cell: (r) => formatNumber(r.runs), align: 'right', className: 'w-16' },
    {
      id: 'avg',
      header: 'Tokens/run',
      value: (r) => r.avgTokens,
      cell: (r) => <span className={r.outlier ? 'text-[var(--orange)]' : undefined}>{formatTokens(r.avgTokens)}</span>,
      align: 'right',
      className: 'w-24',
    },
    {
      id: 'p95',
      header: 'p95/run',
      value: (r) => r.p95Tokens,
      cell: (r) => formatTokens(r.p95Tokens),
      align: 'right',
      className: 'w-20',
    },
    {
      id: 'avgCost',
      header: 'Cost/run',
      value: (r) => r.avgCostUsd,
      cell: (r) => cost(r, r.avgCostUsd),
      align: 'right',
      className: 'w-20',
    },
    {
      id: 'cost',
      header: 'Total cost',
      value: (r) => r.costUsd,
      cell: (r) => cost(r, r.costUsd),
      align: 'right',
      className: 'w-24',
    },
  ]
}

function CostTable<T extends CostRow>({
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
  // Outliers first, then the most cost (as the API orders them).
  const ordered = useMemo(() => [...rows].sort((a, b) => Number(!!b.outlier) - Number(!!a.outlier)), [rows])
  const shown = all ? ordered : ordered.slice(0, TOP_N)
  const flagged = rows.filter((r) => r.outlier).length
  return (
    <section data-testid={testId}>
      <SectionTitle
        className="mb-2"
        actions={
          rows.length > TOP_N && (
            <button type="button" className="text-fg-tertiary hover:text-foreground" onClick={() => setAll(!all)}>
              {all ? `Show top ${TOP_N}` : `Show all ${rows.length}`}
            </button>
          )
        }
      >
        {title}
        {flagged > 0 && <span className="ml-2 font-normal text-[var(--orange)]">{flagged} costly</span>}
      </SectionTitle>
      <div className="overflow-x-auto rounded-xl border bg-card px-2">
        {rows.length ? (
          <DataTable rows={shown} columns={columns} rowKey={rowKey} onRowClick={onRowClick} />
        ) : (
          <EmptyState text={`No ${noun} with runs in this period.`} className="py-8" />
        )}
      </div>
    </section>
  )
}

/** The columns of the person and employee tables. */
function groupColumns(header: string, median: number, people = false): DataColumn<ActivityRunCost>[] {
  return [
    {
      id: 'name',
      header,
      value: (r) => r.name,
      cell: (r) => (
        <span className="flex min-w-0 flex-col gap-0.5 py-1">
          <span className="flex min-w-0 items-center gap-1.5 text-foreground">
            {people && <PersonAvatar name={r.name} contactId={r.id} className="size-5 shrink-0" />}
            {r.assistant && <AssistantMark className="size-4" title="The dashboard assistant" />}
            <span className="truncate">{r.name}</span>
          </span>
          {r.outlier && <Outlier o={r.outlier} median={median} />}
        </span>
      ),
    },
    ...statColumns<ActivityRunCost>(),
  ]
}

export function RunCosts({ data }: { data: ActivityRunCosts | undefined }) {
  const navigate = useNavigate()
  const median = data?.medianTokens ?? 0
  const tasks = useMemo<DataColumn<ActivityTaskCost>[]>(
    () => [
      {
        id: 'name',
        header: 'Task',
        value: (r) => r.name,
        cell: (r) => (
          <span className="flex min-w-0 flex-col gap-0.5 py-1">
            <span className="truncate text-foreground">{r.name}</span>
            <span className="truncate text-micro text-fg-tertiary">
              {[
                r.schedule,
                r.sessionMode === 'fresh' ? 'fresh session per run' : 'one continuing session',
                r.employee.name,
                r.model,
                r.enabled ? null : 'paused',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {r.outlier && <Outlier o={r.outlier} median={median} />}
          </span>
        ),
      },
      ...statColumns<ActivityTaskCost>(),
      {
        id: 'last',
        header: 'Last run',
        value: (r) => r.lastRun?.at ?? '',
        cell: (r) => <span className="text-fg-tertiary">{r.lastRun ? timeAgo(r.lastRun.at) : '—'}</span>,
        align: 'right',
        className: 'w-24',
      },
    ],
    [median],
  )
  const people = useMemo(() => groupColumns('Person', median, true), [median])
  const employees = useMemo(() => groupColumns('Employee', median), [median])

  if (!data) return null
  return (
    <div className="flex flex-col gap-6" data-testid="activity-run-costs">
      <p className="-mb-3 text-micro text-fg-tertiary">
        Cost per run: tokens and cost of each run, on average and at the 95th percentile. The usual run takes{' '}
        {formatTokens(data.medianTokens)} tokens; groups whose runs average over {data.outlierFactor}× that are marked.
      </p>
      <CostTable
        title="Scheduled tasks by cost"
        noun="scheduled tasks"
        testId="activity-task-costs"
        rows={data.tasks}
        columns={tasks}
        rowKey={(r) => r.taskId}
        onRowClick={(r) => navigate(`/schedules?task=${r.taskId}`)}
      />
      <div className="grid gap-6 xl:grid-cols-2">
        <CostTable
          title="Cost per run by person"
          noun="people"
          testId="activity-person-costs"
          rows={data.people}
          columns={people}
          rowKey={(r) => r.id}
          onRowClick={(r) => navigate(`/contacts/${r.id}`)}
        />
        <CostTable
          title="Cost per run by employee"
          noun="employees"
          testId="activity-employee-costs"
          rows={data.employees}
          columns={employees}
          rowKey={(r) => r.id}
          onRowClick={(r) => {
            if (!r.assistant) navigate(`/employees/${r.id}`)
          }}
        />
      </div>
    </div>
  )
}
