import type { HousekeepingAction, HousekeepingRun, HousekeepingSchedule, HousekeepingType } from '@mp/api'
import { ArchiveRestore, ChevronRight, ClipboardCheck, Loader, Moon, Play } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { agoPhrase, formatDateTime, pluralize } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

const TYPE: Record<HousekeepingType, { icon: typeof Moon; label: string; about: string }> = {
  dreaming: {
    icon: Moon,
    label: 'Dreaming',
    about: 'reviews its memories: merges duplicates and archives superseded facts on its own, proposes the rest',
  },
  review: {
    icon: ClipboardCheck,
    label: 'Review',
    about: 'looks at how its work went: paused and stuck runs, failing tools, missing access, usage',
  },
}

const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)

function ScheduleLine({ type, s }: { type: HousekeepingType; s: HousekeepingSchedule }) {
  const t = TYPE[type]
  const Icon = t.icon
  return (
    <div className="flex items-start gap-2 text-mini">
      <Icon className="mt-0.5 size-3.5 shrink-0 text-fg-tertiary" />
      <div className="min-w-0">
        <span className="text-fg-secondary">{t.label}</span> <span className="text-fg-tertiary">{t.about}.</span>
        <div className="text-micro text-fg-quaternary">
          {s.enabled ? (
            <>
              <code className="font-mono">{s.cron}</code> ({s.timezone}) · next {s.nextAt ? formatDateTime(s.nextAt) : 'never'}
            </>
          ) : (
            'Off on a schedule; run it now when you want one.'
          )}
        </div>
      </div>
    </div>
  )
}

/** One thing dreaming did on its own, with Restore while it is still archived. */
function ActionRow({ a, onRestored }: { a: HousekeepingAction; onRestored(): void }) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const restore = async () => {
    setBusy(true)
    try {
      await api.restoreMemory(a.memoryId)
      toast('Restored', { description: 'Employees recall it again.' })
      onRestored()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="flex items-start gap-2 py-1" data-testid="housekeeping-action">
      <div className="min-w-0 flex-1">
        <Link to={`/memory/${a.memoryId}`} className={cn('hover:underline', a.archived ? 'text-fg-tertiary line-through' : '')}>
          {a.summary}
        </Link>
        <div className="text-micro text-fg-quaternary">
          {a.action === 'merge' ? 'Merged' : 'Archived'}: {a.reason}
        </div>
      </div>
      {a.archived ? (
        <Button size="xs" variant="ghost" onClick={restore} disabled={busy} aria-label={`Restore ${a.summary}`}>
          <ArchiveRestore /> Restore
        </Button>
      ) : (
        <span className="text-micro text-fg-quaternary">{a.archived === null ? 'gone' : 'restored'}</span>
      )}
    </li>
  )
}

function RunDetail({ r, reload }: { r: HousekeepingRun; reload(): void }) {
  return (
    <div className="flex flex-col gap-2 border-t px-3 py-2 text-mini" data-testid="housekeeping-detail">
      {r.note && <p className="text-fg-tertiary">{r.note}</p>}
      {r.error && <p className="text-[var(--red)]">Failed: {r.error}</p>}
      {r.report && (
        <>
          <p className="whitespace-pre-wrap text-fg-secondary">{r.report.text.split('\n')[0]}</p>
          {r.report.summary && <p className="text-fg-secondary">{r.report.summary}</p>}
          {r.report.suggestions.length > 0 && (
            <ul className="flex list-disc flex-col gap-1 pl-4 text-fg-secondary">
              {r.report.suggestions.map((sg) => (
                <li key={sg.text}>
                  {sg.text}{' '}
                  {sg.proposalId && (
                    <Link to={`/proposals/${sg.proposalId}`} className="text-[#828fff] hover:underline">
                      Review the proposal
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!!r.report.signals.pausedRuns.length && (
            <div className="text-micro text-fg-tertiary">
              Paused:{' '}
              {r.report.signals.pausedRuns.map((p) => (
                <Link key={p.runId} to={`/sessions/${p.sessionId}`} className="mr-2 text-[#828fff] hover:underline">
                  {p.reason}
                </Link>
              ))}
            </div>
          )}
        </>
      )}
      {r.applied.length > 0 && (
        <div>
          <div className="text-micro text-fg-tertiary">Done on its own (restore to undo)</div>
          <ul className="divide-y">
            {r.applied.map((a) => (
              <ActionRow key={a.memoryId} a={a} onRestored={reload} />
            ))}
          </ul>
        </div>
      )}
      {r.proposalIds.length > 0 && (
        <div className="text-micro">
          <span className="text-fg-tertiary">Left for an admin: </span>
          {r.proposalIds.map((id) => (
            <Link key={id} to={`/proposals/${id}`} className="mr-2 text-[#828fff] hover:underline">
              Proposal
            </Link>
          ))}
        </div>
      )}
      {!r.note && !r.error && !r.report && !r.applied.length && !r.proposalIds.length && r.state === 'done' && (
        <p className="text-fg-tertiary">Nothing to change.</p>
      )}
    </div>
  )
}

function runLine(r: HousekeepingRun): string {
  if (r.state === 'queued') return 'waiting to start'
  if (r.state === 'running') return 'working…'
  if (r.state === 'failed') return 'failed'
  if (r.type === 'review') return pluralize(r.report?.suggestions.length ?? 0, 'suggestion')
  const parts = [pluralize(r.stats.memories, 'memory', 'memories')]
  if (r.applied.length) parts.push(`${r.applied.length} archived`)
  if (r.proposalIds.length) parts.push(pluralize(r.proposalIds.length, 'proposal'))
  if (r.stats.tokens) parts.push(`${fmtTokens(r.stats.tokens)} tokens`)
  if (r.stats.capped) parts.push('stopped at its cap')
  return parts.join(' · ')
}

/**
 * The employee page's Housekeeping section (admins): when dreaming and the review run, Run now, and the
 * latest runs with what they did on their own (Restore undoes it) and the proposals they left.
 */
export function HousekeepingSection({ employeeId }: { employeeId: string }) {
  const { can } = useAuth()
  const admin = can('admin')
  const api = useApi()
  const o = useLoad((a) => (admin ? a.housekeeping(employeeId) : Promise.resolve(null)), [employeeId, admin])
  const [open, setOpen] = useState<string | null>(null)
  const [starting, setStarting] = useState<HousekeepingType | null>(null)
  const busy = o.data?.runs.some((r) => r.state === 'queued' || r.state === 'running')
  useEffect(() => {
    if (!busy) return
    const t = setInterval(o.reload, 2000)
    return () => clearInterval(t)
  }, [busy, o.reload])
  if (!admin) return null

  const run = async (type: HousekeepingType) => {
    setStarting(type)
    try {
      const r = await api.runHousekeeping(employeeId, type)
      toast(`${TYPE[type].label} started`)
      setOpen(r.id)
      o.reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(null)
    }
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="housekeeping-title" id="housekeeping" data-testid="housekeeping">
      <SectionTitle
        actions={
          <span className="flex gap-1">
            {(['dreaming', 'review'] as const).map((t) => (
              <Button key={t} size="xs" variant="ghost" className="text-fg-tertiary" onClick={() => run(t)} disabled={!!starting}>
                <Play />
                {TYPE[t].label} now
              </Button>
            ))}
          </span>
        }
      >
        <span id="housekeeping-title">Housekeeping</span>
      </SectionTitle>
      {o.error && !o.data ? (
        <ErrorState error={o.error} retry={o.reload} />
      ) : !o.data ? (
        <LoadingRows rows={2} />
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <ScheduleLine type="dreaming" s={o.data.schedules.dreaming} />
            <ScheduleLine type="review" s={o.data.schedules.review} />
          </div>
          {o.data.runs.length === 0 ? (
            <p className="text-fg-tertiary">No runs yet.</p>
          ) : (
            <ul className="flex flex-col rounded-xl border bg-level-1">
              {o.data.runs.map((r) => {
                const t = TYPE[r.type]
                const Icon = r.state === 'queued' || r.state === 'running' ? Loader : t.icon
                const expanded = open === r.id
                return (
                  <li key={r.id} className="border-b last:border-b-0" data-testid="housekeeping-run">
                    <button
                      type="button"
                      onClick={() => setOpen(expanded ? null : r.id)}
                      aria-expanded={expanded}
                      className="flex h-9 w-full min-w-0 items-center gap-2 px-3 text-left text-mini transition-quick hover:bg-secondary"
                    >
                      <ChevronRight
                        className={cn('size-3.5 shrink-0 text-fg-quaternary transition-quick', expanded && 'rotate-90')}
                      />
                      <Icon className={cn('size-3.5 shrink-0 text-fg-tertiary', r.state === 'failed' && 'text-[var(--red)]')} />
                      <span className="shrink-0 text-fg-secondary">{t.label}</span>
                      <span className="min-w-0 truncate text-fg-tertiary">{runLine(r)}</span>
                      <span className="ml-auto shrink-0 text-micro text-fg-quaternary" title={formatDateTime(r.createdAt)}>
                        {r.trigger === 'manual' ? 'by hand · ' : ''}
                        {agoPhrase(r.finishedAt ?? r.createdAt)}
                      </span>
                    </button>
                    {expanded && <RunDetail r={r} reload={o.reload} />}
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </section>
  )
}
