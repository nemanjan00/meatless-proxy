import type { ScheduledTask } from '@mp/api'
import { CalendarClock, Pause, Pencil, Play, RotateCcw, Undo2 } from 'lucide-react'
import { useMemo } from 'react'
import { Link } from 'react-router'
import { OutcomeIcon, zoneNote } from '@/components/schedule-calendar.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { useLoad } from '@/lib/api.tsx'
import { untilPhrase } from '@/lib/schedules.ts'

const DAY = 86_400_000
/** How far back the recent runs go, and how far ahead the next times. */
const PAST_DAYS = 30
const AHEAD_DAYS = 60
const NEXT_SHOWN = 5
const RUNS_SHOWN = 8

/** `Mon Dec 7, 09:00`, in the viewer's time zone. */
const local = (iso: string) =>
  new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[96px_1fr] items-baseline gap-2 text-micro">
      <span className="text-fg-tertiary">{label}</span>
      <span className="min-w-0 text-fg-secondary">{children}</span>
    </div>
  )
}

/**
 * A task at a glance, from the calendar or the list: what it does, who does it, when (in the viewer's time and
 * its own), its next times and its recent runs, with run now, pause, resume and edit for those who may.
 */
export function ScheduleDetailDialog({
  task,
  onClose,
  onEdit,
  onRun,
  onToggle,
  busy,
  version,
}: {
  task: ScheduledTask | null
  onClose(): void
  onEdit(t: ScheduledTask): void
  onRun(t: ScheduledTask): void
  onToggle(t: ScheduledTask): void
  busy: boolean
  /** Changes when the task changes, to load its times again. */
  version?: unknown
}) {
  const id = task?.id ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new task or a change to it is a new "now"
  const now = useMemo(() => Date.now(), [id, version])
  const ahead = useLoad(
    (a) =>
      id
        ? a.scheduleOccurrences({
            taskId: id,
            from: new Date(now).toISOString(),
            to: new Date(now + AHEAD_DAYS * DAY).toISOString(),
          })
        : Promise.resolve(null),
    [id, now],
  )
  const past = useLoad(
    (a) =>
      id
        ? a.scheduleOccurrences({
            taskId: id,
            from: new Date(now - PAST_DAYS * DAY).toISOString(),
            to: new Date(now).toISOString(),
          })
        : Promise.resolve(null),
    [id, now],
  )
  const next = (ahead.data?.items[0]?.occurrences ?? []).slice(0, NEXT_SHOWN)
  const runs = [...(past.data?.items[0]?.runs ?? []), ...(ahead.data?.items[0]?.runs ?? [])].reverse().slice(0, RUNS_SHOWN)
  const KindIcon = task?.kind === 'follow_up' ? Undo2 : CalendarClock

  return (
    <Dialog open={!!task} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90svh] gap-4 overflow-y-auto sm:max-w-[560px]" data-testid="schedule-detail">
        {task && (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <KindIcon className="size-4 shrink-0 text-fg-tertiary" strokeWidth={1.75} />
                <span className="min-w-0 truncate">{task.name}</span>
              </DialogTitle>
              <DialogDescription className="whitespace-pre-wrap">{task.instruction}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Field label="Employee">
                <span className="inline-flex items-center gap-1.5">
                  <EmployeeAvatar name={task.employee.name} id={task.employee.id} className="size-3.5" />
                  {task.employee.name}
                </span>
              </Field>
              <Field label="When">{task.description}</Field>
              <Field label="State">
                {task.done ? 'finished' : task.enabled ? 'enabled' : 'paused'}
                {task.nextRunAt ? ` · next ${untilPhrase(task.nextRunAt)}` : ''}
              </Field>
              {task.requester && <Field label="Asked by">{task.requester.name}</Field>}
              {task.report && <Field label="Reports in">{task.report.label}</Field>}
              {task.session && (
                <Field label="Session">
                  <Link to={`/sessions/${task.session.id}`} className="hover:text-foreground hover:underline">
                    {task.session.title}
                  </Link>
                  {task.kind === 'task' && (
                    <span className="text-fg-tertiary">
                      {task.sessionMode === 'fresh' ? ' · a fresh one per run' : ' · every run continues it'}
                    </span>
                  )}
                </Field>
              )}
              {task.kind === 'task' && (task.model || task.defaultModel) && (
                <Field label="Model">
                  <span className="font-mono text-micro">{task.model ?? task.defaultModel}</span>
                  {!task.model && <span className="text-fg-tertiary"> · task default</span>}
                </Field>
              )}
            </div>
            <section className="flex flex-col gap-1" data-testid="detail-next">
              <h3 className="text-micro font-medium text-fg-tertiary">Next times</h3>
              {!ahead.data ? (
                <span className="text-micro text-fg-quaternary">Loading…</span>
              ) : next.length === 0 ? (
                <span className="text-micro text-fg-quaternary">
                  {task.done ? 'It already ran.' : `Nothing in the next ${AHEAD_DAYS} days.`}
                </span>
              ) : (
                <ul className="flex flex-col text-micro">
                  {next.map((at) => {
                    const note = zoneNote(task, at)
                    return (
                      <li key={at} className="flex items-baseline gap-2 py-0.5">
                        <span className="tabular-nums text-fg-secondary">{local(at)}</span>
                        {note && <span className="truncate text-fg-quaternary">{note}</span>}
                        {!task.enabled && <span className="text-[var(--status-paused)]">if resumed</span>}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
            <section className="flex flex-col gap-1" data-testid="detail-runs">
              <h3 className="text-micro font-medium text-fg-tertiary">Recent runs</h3>
              {!past.data ? (
                <span className="text-micro text-fg-quaternary">Loading…</span>
              ) : runs.length === 0 ? (
                <span className="text-micro text-fg-quaternary">No runs in the last {PAST_DAYS} days.</span>
              ) : (
                <ul className="flex flex-col text-micro">
                  {runs.map((r) => {
                    const body = (
                      <>
                        <OutcomeIcon run={r} />
                        <span className="tabular-nums text-fg-secondary">{local(r.at)}</span>
                        {r.manual && <span className="text-fg-quaternary">run now</span>}
                      </>
                    )
                    const sessionId = r.sessionId
                    return (
                      <li key={`${r.at}:${r.runId ?? ''}`} className="flex items-center gap-2 py-0.5" data-testid="detail-run">
                        {sessionId ? (
                          <Link to={`/sessions/${sessionId}`} className="inline-flex items-center gap-2 hover:text-foreground">
                            {body}
                          </Link>
                        ) : (
                          body
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
            {task.canManage && (
              <div className="flex flex-wrap justify-end gap-2">
                {task.kind === 'task' && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => onRun(task)}>
                    <Play />
                    Run now
                  </Button>
                )}
                {!task.done && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggle(task)}>
                    {task.enabled ? <Pause /> : <RotateCcw />}
                    {task.enabled ? 'Pause' : 'Resume'}
                  </Button>
                )}
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => onEdit(task)}>
                  <Pencil />
                  Edit
                </Button>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
