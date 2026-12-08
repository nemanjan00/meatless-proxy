import type { ActivityRange, ResponseChannel, ResponseEmployee, ResponsePercentiles, ResponseRun, ResponseStats } from '@mp/api'
import { useMemo } from 'react'
import { Link, useNavigate } from 'react-router'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { formatMs, formatNumber, timeAgo } from '@/lib/format.ts'

/**
 * Usage → Activity, response times (admins): for runs a person's message started, how long until the first reply
 * reached them and until the run was done (median and p90), per employee and channel, the requests no reply
 * reached, and the slowest. Data from `GET /api/usage/response-times` (docs/spec.md#response-times).
 */

const secs = (s: number | null) => (s === null ? '—' : formatMs(s * 1000))
const pair = (p: ResponsePercentiles) => (p.median === null ? '—' : `${secs(p.median)} · ${secs(p.p90)}`)

function statColumns<T extends ResponseStats>(): DataColumn<T>[] {
  return [
    {
      id: 'asked',
      header: 'Asked',
      value: (r) => r.asked,
      cell: (r) => formatNumber(r.asked),
      align: 'right',
      className: 'w-16',
    },
    {
      id: 'unanswered',
      header: 'No reply',
      value: (r) => r.unanswered,
      cell: (r) => (
        <span className={r.unanswered ? 'text-[var(--orange)]' : 'text-fg-tertiary'}>{formatNumber(r.unanswered)}</span>
      ),
      align: 'right',
      className: 'w-20',
    },
    {
      id: 'first',
      header: 'First reply (median · p90)',
      value: (r) => r.firstReply.median ?? -1,
      cell: (r) => <span className="tabular-nums">{pair(r.firstReply)}</span>,
      align: 'right',
      className: 'w-44',
    },
    {
      id: 'done',
      header: 'Done (median · p90)',
      value: (r) => r.done.median ?? -1,
      cell: (r) => <span className="tabular-nums text-fg-secondary">{pair(r.done)}</span>,
      align: 'right',
      className: 'w-40',
    },
  ]
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-micro text-fg-tertiary">{label}</div>
      <div className="mt-0.5 text-title2 font-semibold tabular-nums">{value}</div>
      <div className="text-micro text-fg-quaternary">{sub}</div>
    </div>
  )
}

/** One run of the slowest or unanswered list, linking to its session. */
function RunRow({ r }: { r: ResponseRun }) {
  return (
    <li className="flex h-9 items-center gap-3 px-2 text-mini">
      <Link to={`/sessions/${r.sessionId}`} className="min-w-0 flex-1 truncate text-fg-secondary hover:underline">
        {r.sessionTitle}
      </Link>
      <span className="hidden shrink-0 truncate text-micro text-fg-tertiary sm:inline">
        {r.personName} · {r.employeeName}
        {r.channelName ? ` · ${r.channelName}` : ''}
      </span>
      <span className="w-20 shrink-0 text-right tabular-nums">
        {r.firstReplyS !== null ? secs(r.firstReplyS) : <span className="text-[var(--orange)]">no reply</span>}
      </span>
      <span className="w-10 shrink-0 text-right text-micro text-fg-quaternary">{timeAgo(r.askedAt)}</span>
    </li>
  )
}

function RunList({ title, rows, empty, testId }: { title: string; rows: ResponseRun[]; empty: string; testId: string }) {
  return (
    <section data-testid={testId}>
      <SectionTitle className="mb-2">{title}</SectionTitle>
      <div className="rounded-xl border bg-card px-2">
        {rows.length ? (
          <ul className="divide-y">
            {rows.map((r) => (
              <RunRow key={r.runId} r={r} />
            ))}
          </ul>
        ) : (
          <EmptyState text={empty} className="py-8" />
        )}
      </div>
    </section>
  )
}

export function ResponseTimesSection({ range }: { range: ActivityRange }) {
  const navigate = useNavigate()
  const data = useLoad((api) => api.responseTimes(range), [range])
  useLiveReload(['now'], data.reload, ['run.state'], 5000)
  const employees = useMemo<DataColumn<ResponseEmployee>[]>(
    () => [
      {
        id: 'name',
        header: 'Employee',
        value: (r) => r.name,
        cell: (r) => <span className="truncate text-foreground">{r.name}</span>,
      },
      ...statColumns<ResponseEmployee>(),
    ],
    [],
  )
  const channels = useMemo<DataColumn<ResponseChannel>[]>(
    () => [
      {
        id: 'name',
        header: 'Channel',
        value: (r) => r.label,
        cell: (r) => (
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-foreground">{r.label}</span>
            <span className="truncate font-mono text-micro text-fg-tertiary">{r.source}</span>
          </span>
        ),
      },
      ...statColumns<ResponseChannel>(),
    ],
    [],
  )
  const r = data.data
  if (data.error && !r) return <ErrorState error={data.error} retry={data.reload} />
  if (!r) return <LoadingRows />
  const t = r.totals
  return (
    <div className="flex flex-col gap-6" data-testid="response-times">
      <SectionTitle>Response times</SectionTitle>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="response-totals">
        <Stat label="First reply, median" value={secs(t.firstReply.median)} sub={`p90 ${secs(t.firstReply.p90)}`} />
        <Stat label="Done, median" value={secs(t.done.median)} sub={`p90 ${secs(t.done.p90)}`} />
        <Stat
          label="Requests from people"
          value={formatNumber(t.asked)}
          sub={`${formatNumber(t.handedOff)} handed off · ${formatNumber(t.declined)} needed no reply`}
        />
        <Stat
          label="No reply"
          value={formatNumber(t.unanswered)}
          sub={t.asked ? `${Math.round((t.unanswered / t.asked) * 100)}% of requests` : '—'}
        />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <section data-testid="response-employees">
          <SectionTitle className="mb-2">By employee</SectionTitle>
          <div className="rounded-xl border bg-card px-2">
            {r.employees.length ? (
              <DataTable
                rows={r.employees}
                columns={employees}
                rowKey={(x) => x.employeeId}
                initialSort={[{ id: 'asked', desc: true }]}
                onRowClick={(x) => navigate(`/employees/${x.employeeId}`)}
              />
            ) : (
              <EmptyState text="No requests from people in this period." className="py-8" />
            )}
          </div>
        </section>
        <section data-testid="response-channels">
          <SectionTitle className="mb-2">By channel</SectionTitle>
          <div className="rounded-xl border bg-card px-2">
            {r.channels.length ? (
              <DataTable rows={r.channels} columns={channels} rowKey={(x) => x.key} initialSort={[{ id: 'asked', desc: true }]} />
            ) : (
              <EmptyState text="No requests from people in this period." className="py-8" />
            )}
          </div>
        </section>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <RunList title="Slowest to reply" rows={r.slowest} empty="No replies in this period." testId="response-slowest" />
        <RunList title="No reply" rows={r.unanswered} empty="Every request got a reply." testId="response-unanswered" />
      </div>
    </div>
  )
}
