import {
  type DreamingApply,
  type HousekeepingAction,
  type HousekeepingRun,
  type HousekeepingSchedule,
  type HousekeepingType,
  type ReviewStruggles,
  STRUGGLE_KINDS,
  type StruggleKind,
} from '@mp/api'
import { ChevronRight, ClipboardCheck, Loader, Moon, Play, Undo2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { agoPhrase, formatDateTime, pluralize, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

const TYPE: Record<HousekeepingType, { icon: typeof Moon; label: string; about: string }> = {
  dreaming: {
    icon: Moon,
    label: 'Dreaming',
    about:
      'reviews its memories: merges duplicates, archives superseded facts and fixes rules and conflicts (as far as it may), proposes the rest',
  },
  review: {
    icon: ClipboardCheck,
    label: 'Review',
    about:
      'looks at how its work went: where people struggled with it, paused and stuck runs, failing tools, missing access, usage',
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
          {s.featureOff ? (
            <span data-testid="housekeeping-feature-off">Turned off in Settings → Features: no runs, scheduled or by hand.</span>
          ) : s.enabled ? (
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

const APPLY: Record<DreamingApply, string> = {
  everything: 'Applies everything it finds (undo below)',
  all: "Applies what it finds, except rules, people's corrections and unsure calls",
  safe: 'Applies only sure duplicates and older values',
  none: 'Proposes everything',
}

const ACTION: Record<HousekeepingAction['action'], string> = { merge: 'Merged', archive: 'Archived', update: 'Rewrote' }

/** One thing dreaming did on its own, with Undo while it stands (restore an archive, put back a rewrite). */
function ActionRow({ a, runId, onUndone }: { a: HousekeepingAction; runId: string; onUndone(): void }) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const undo = async () => {
    setBusy(true)
    try {
      await api.undoHousekeepingAction(runId, a.memoryId)
      toast('Undone', { description: a.action === 'update' ? 'It says what it said before.' : 'Employees recall it again.' })
      onUndone()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const stands = a.action === 'update' ? !a.undoneAt : !!a.archived
  return (
    <li className="flex items-start gap-2 py-1" data-testid="housekeeping-action">
      <div className="min-w-0 flex-1">
        <Link
          to={`/memory/${a.memoryId}`}
          className={cn('hover:underline', a.action !== 'update' && a.archived ? 'text-fg-tertiary line-through' : '')}
        >
          {a.summary}
        </Link>
        {a.previous && <div className="text-micro text-fg-tertiary">Was: {a.previous.summary}</div>}
        <div className="text-micro text-fg-quaternary">
          {ACTION[a.action]}: {a.reason}
        </div>
      </div>
      {stands ? (
        <Button size="xs" variant="ghost" onClick={undo} disabled={busy} aria-label={`Undo ${a.summary}`}>
          <Undo2 /> Undo
        </Button>
      ) : (
        <span className="text-micro text-fg-quaternary">{a.archived === null ? 'gone' : 'undone'}</span>
      )}
    </li>
  )
}

const STRUGGLE: Record<StruggleKind, string> = {
  no_reply: 'No reply',
  slow_reply: 'Slow first reply',
  repeated: 'Asked again',
  correction: 'Corrections',
  missing_access: 'Missing access',
  waiting: 'Waiting on a paused or stuck run',
}

/** The review's struggle report: the worst few of each kind, each linking to its session. */
function StruggleList({ st }: { st: ReviewStruggles }) {
  const kinds = STRUGGLE_KINDS.filter((k) => st.counts[k])
  if (!kinds.length) return null
  return (
    <div className="flex flex-col gap-2" data-testid="housekeeping-struggles">
      <div className="text-micro text-fg-tertiary">Where people struggled</div>
      {kinds.map((k) => {
        const items = st.items.filter((i) => i.kind === k)
        return (
          <div key={k}>
            <div className="text-micro text-fg-secondary">
              {STRUGGLE[k]} <span className="text-fg-quaternary">{st.counts[k]}</span>
              {st.counts[k] > items.length && <span className="text-fg-quaternary"> · worst {items.length}</span>}
            </div>
            <ul className="flex flex-col">
              {items.map((i) => (
                <li key={`${i.runId ?? i.sessionId}-${i.at}-${i.text}`} className="flex items-start gap-2 py-0.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-fg-secondary">
                      {i.personName ?? 'Someone'}
                      {i.where ? <span className="text-fg-tertiary"> in {i.where}</span> : null}: {i.text}
                    </div>
                    {i.quote && <div className="truncate text-micro text-fg-tertiary">“{i.quote}”</div>}
                  </div>
                  {i.sessionId && (
                    <Link to={`/sessions/${i.sessionId}`} className="shrink-0 text-micro text-[#828fff] hover:underline">
                      Session
                    </Link>
                  )}
                  <span className="min-w-8 shrink-0 text-right whitespace-nowrap text-micro text-fg-quaternary">
                    {timeAgo(i.at)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </div>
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
          {r.report.signals.struggles && <StruggleList st={r.report.signals.struggles} />}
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
      {r.stats.coverage && (
        <p className="text-micro text-fg-tertiary" data-testid="housekeeping-coverage">
          {r.stats.coverage.reviewed} of {pluralize(r.stats.coverage.total, 'memory', 'memories')} reviewed since they last
          changed
          {r.stats.capped ? '; the next run starts with the rest' : ''}.
        </p>
      )}
      {r.applied.length > 0 && (
        <div>
          <div className="text-micro text-fg-tertiary">
            Done on its own{r.apply ? ` (${r.apply})` : ''}: undo what you disagree with
          </div>
          <ul className="divide-y">
            {r.applied.map((a) => (
              <ActionRow key={a.memoryId} a={a} runId={r.id} onUndone={reload} />
            ))}
          </ul>
        </div>
      )}
      {r.decisions && r.decisions.proposed > 0 && (
        <p className="text-micro text-fg-tertiary">
          {r.decisions.pending
            ? `${pluralize(r.decisions.pending, 'proposed edit')} waiting for an admin.`
            : `Admins kept ${r.decisions.approved} of ${pluralize(r.decisions.proposed, 'proposed edit')}.`}
        </p>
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
  if (r.applied.length) parts.push(`${r.applied.length} changed`)
  if (r.proposalIds.length) parts.push(pluralize(r.proposalIds.length, 'proposal'))
  if (r.stats.tokens) parts.push(`${fmtTokens(r.stats.tokens)} tokens`)
  if (r.stats.capped) parts.push('stopped at its cap')
  return parts.join(' · ')
}

/** What dreaming may change on its own for this owner: the deployment default, or an override. */
function ApplyMode({
  value,
  onChange,
}: {
  value: { mode: DreamingApply; default: DreamingApply; override: DreamingApply | null; featureOff?: boolean }
  onChange(mode: DreamingApply | null): void
}) {
  if (value.featureOff)
    return (
      <p className="text-mini text-fg-tertiary" data-testid="housekeeping-apply-off">
        Dreaming only proposes: applying changes on its own is turned off in Settings → Features.
      </p>
    )
  return (
    <div className="flex flex-wrap items-center gap-2 text-mini">
      <span className="text-fg-tertiary">Dreaming</span>
      <Select value={value.override ?? 'default'} onValueChange={(v) => onChange(v === 'default' ? null : (v as DreamingApply))}>
        <SelectTrigger
          size="sm"
          aria-label="What dreaming changes on its own"
          className="h-7 w-auto text-mini data-[size=sm]:h-7"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="default">Default: {APPLY[value.default].toLowerCase()}</SelectItem>
          {(['everything', 'all', 'safe', 'none'] as const).map((m) => (
            <SelectItem key={m} value={m}>
              {APPLY[m]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

/**
 * The employee page's Housekeeping section (admins), and the shared memories' on the Memory page
 * (`employeeId` = `shared_memories`): when dreaming and the review run, Run now, what dreaming may change on
 * its own, its coverage and how admins decided its proposals, and the latest runs with what they did on their
 * own (Undo reverts it) and the proposals they left.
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

  const setApply = async (mode: DreamingApply | null) => {
    try {
      await api.setHousekeeping(employeeId, { dreamingApply: mode })
      toast('Saved', { description: mode ? APPLY[mode] : 'Back to the default' })
      o.reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }
  const types = o.data?.types ?? ['dreaming', 'review']
  const approval = o.data?.approval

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
            {types.map((t) => (
              <Button
                key={t}
                size="xs"
                variant="ghost"
                className="text-fg-tertiary"
                onClick={() => run(t)}
                disabled={!!starting || !!o.data?.schedules[t]?.featureOff}
              >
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
            {o.data.types.map((t) => (
              <ScheduleLine key={t} type={t} s={o.data!.schedules[t]} />
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <ApplyMode value={o.data.dreamingApply} onChange={setApply} />
            <p className="text-micro text-fg-quaternary" data-testid="housekeeping-signal">
              {o.data.coverage
                ? `${o.data.coverage.reviewed} of ${pluralize(o.data.coverage.total, 'memory', 'memories')} reviewed since they last changed. `
                : ''}
              {approval && approval.proposed > 0
                ? `Last 7 days: admins kept ${approval.approved} of ${pluralize(approval.proposed, 'proposed edit')} (${Math.round((100 * approval.approved) / approval.proposed)}%).`
                : 'No proposed edits decided in the last 7 days.'}
            </p>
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
