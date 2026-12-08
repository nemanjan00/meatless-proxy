import type { ActivityRange, FeedbackEmployee, FeedbackItem, FeedbackRating } from '@mp/api'
import { BookmarkPlus, ThumbsDown, ThumbsUp } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { formatNumber, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/**
 * Explicit feedback on employees' replies (docs/spec.md#feedback-on-replies): 👍, 👎 and saved notes, in harness
 * chat and Slack. The session view lists a session's; Usage → Activity shows each employee's satisfaction.
 */

const ICON: Record<FeedbackRating, typeof ThumbsUp> = { positive: ThumbsUp, negative: ThumbsDown, note: BookmarkPlus }
const LABEL: Record<FeedbackRating, string> = { positive: 'Helpful', negative: 'Not helpful', note: 'Saved as a note' }
const COLOR: Record<FeedbackRating, string> = {
  positive: 'text-[var(--green)]',
  negative: 'text-[var(--red)]',
  note: 'text-[var(--blue)]',
}

/** 0.83 -> "83%"; none rated -> "–". */
export const satisfactionText = (s: number | null) => (s === null ? '–' : `${Math.round(s * 100)}%`)

/** A session's feedback, oldest first: who, what, where and what they said. Nothing when there is none. */
export function SessionFeedback({ sessionId, className }: { sessionId: string; className?: string }) {
  const list = useLoad((api) => api.sessionFeedback(sessionId), [sessionId])
  useLiveReload([`session:${sessionId}`], list.reload)
  const items = list.data ?? []
  if (!items.length) return null
  const count = (r: FeedbackRating) => items.filter((f) => f.rating === r).length
  return (
    <section className={className} data-testid="session-feedback">
      <SectionTitle className="mt-5 mb-1">
        Feedback{' '}
        <span className="text-fg-quaternary">
          {count('positive')} 👍 · {count('negative')} 👎{count('note') ? ` · ${count('note')} 📝` : ''}
        </span>
      </SectionTitle>
      {items.map((f) => (
        <FeedbackRow key={f.id} f={f} />
      ))}
    </section>
  )
}

function FeedbackRow({ f }: { f: FeedbackItem }) {
  const Icon = ICON[f.rating]
  return (
    <div className="flex min-w-0 gap-2 px-1 py-1 text-mini" title={f.excerpt}>
      <Icon className={cn('mt-0.5 size-3.5 shrink-0', COLOR[f.rating])} aria-label={LABEL[f.rating]} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-fg-secondary">{f.name ?? 'Someone'}</span>
          <span className="shrink-0 text-micro text-fg-quaternary">
            {f.source === 'chat' ? 'chat' : f.source} · {timeAgo(f.at)} ago
          </span>
        </div>
        {f.comment && <p className="text-micro text-fg-tertiary">“{f.comment}”</p>}
      </div>
    </div>
  )
}

/** Usage → Activity's Feedback section: 👍, 👎 and notes per employee over the range, and the share of 👍. */
export function FeedbackActivity({ range }: { range: ActivityRange }) {
  const navigate = useNavigate()
  const data = useLoad((api) => api.feedbackSummary(range), [range])
  const columns = useMemo<DataColumn<FeedbackEmployee>[]>(
    () => [
      {
        id: 'name',
        header: 'Employee',
        value: (r) => r.name,
        cell: (r) => <span className="truncate text-foreground">{r.name}</span>,
      },
      {
        id: 'satisfaction',
        header: 'Satisfaction',
        value: (r) => r.satisfaction ?? -1,
        cell: (r) => (
          <span className="flex items-center justify-end gap-2">
            {r.satisfaction !== null && (
              <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-secondary sm:block" aria-hidden>
                <span className="block h-full bg-[var(--green)]" style={{ width: `${Math.round(r.satisfaction * 100)}%` }} />
              </span>
            )}
            <span className="tabular-nums">{satisfactionText(r.satisfaction)}</span>
          </span>
        ),
        align: 'right',
        className: 'w-36',
      },
      {
        id: 'positive',
        header: '👍',
        value: (r) => r.positive,
        cell: (r) => formatNumber(r.positive),
        align: 'right',
        className: 'w-16',
      },
      {
        id: 'negative',
        header: '👎',
        value: (r) => r.negative,
        cell: (r) => formatNumber(r.negative),
        align: 'right',
        className: 'w-16',
      },
      {
        id: 'notes',
        header: 'Notes',
        value: (r) => r.notes,
        cell: (r) => formatNumber(r.notes),
        align: 'right',
        className: 'w-16',
      },
    ],
    [],
  )
  const rows = data.data?.employees ?? []
  return (
    <section data-testid="activity-feedback">
      <SectionTitle className="mb-2">Feedback on replies</SectionTitle>
      <div className="rounded-xl border bg-card px-2">
        {rows.length ? (
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(r) => r.employeeId}
            onRowClick={(r) => navigate(`/employees/${r.employeeId}`)}
            initialSort={[{ id: 'positive', desc: true }]}
          />
        ) : (
          <EmptyState
            text={data.error ? 'Feedback could not be loaded.' : 'No 👍, 👎 or saved notes on replies in this period.'}
            className="py-8"
          />
        )}
      </div>
    </section>
  )
}
