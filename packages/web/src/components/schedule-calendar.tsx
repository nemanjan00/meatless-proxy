import type { ScheduledTask, ScheduleRunMark } from '@mp/api'
import {
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  Globe,
  Pause,
  Repeat,
} from 'lucide-react'
import { type CSSProperties, useEffect, useMemo, useRef } from 'react'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { EmployeeAvatar, hueFor } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import {
  agendaDays,
  type CalendarEntry,
  type CalendarMode,
  clockOf,
  dayKey,
  entriesByDay,
  isToday,
  rangeOf,
  rangeQuery,
  rangeTitle,
  shift,
  startOfDay,
} from '@/lib/calendar.ts'
import { browserTimezone, formatIn } from '@/lib/schedules.ts'
import { cn } from '@/lib/utils.ts'

/** How many rows a month cell shows before "+N more". */
const MONTH_CELL_ROWS = 3
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

const OUTCOMES: Record<
  ScheduleRunMark['outcome'],
  { label: string; Icon: typeof CircleCheck; color: string; animated?: boolean }
> = {
  done: { label: 'Done', Icon: CircleCheck, color: 'var(--status-completed)' },
  failed: { label: 'Failed', Icon: CircleX, color: 'var(--status-failed)' },
  skipped: { label: 'Skipped', Icon: CircleSlash, color: 'var(--fg-tertiary)' },
  running: { label: 'Running', Icon: CircleDot, color: 'var(--status-running)', animated: true },
}

/** What became of a firing: done, failed, skipped (missed shows as such) or still going. */
export function OutcomeIcon({ run, className }: { run: ScheduleRunMark; className?: string }) {
  const o = OUTCOMES[run.outcome]
  const label = run.state === 'missed' ? 'Missed' : run.state === 'queued' ? 'Queued' : o.label
  return (
    <o.Icon
      role="img"
      aria-label={label}
      data-outcome={run.outcome}
      className={cn('size-3.5 shrink-0', o.animated && 'animate-status', className)}
      style={{ color: o.color }}
      strokeWidth={1.75}
    />
  )
}

/** A time in the task's own zone, when it isn't the viewer's: `Fri Oct 2, 16:00 Europe/Belgrade`. */
export function zoneNote(task: ScheduledTask, at: string, viewerTz = browserTimezone()): string | null {
  return task.timezone === viewerTz ? null : `${formatIn(at, task.timezone)} ${task.timezone}`
}

function ZoneMark({ task, at }: { task: ScheduledTask; at: string }) {
  const note = zoneNote(task, at)
  if (!note) return null
  return <Globe role="img" aria-label={`In ${note}`} className="size-3 shrink-0 text-fg-quaternary" strokeWidth={1.75} />
}

function entryTitle(e: CalendarEntry): string {
  const who = e.task.employee.name
  if (e.type === 'dense') {
    const failed = e.runs.filter((r) => r.outcome === 'failed').length
    return `${e.task.name} · ${who} · ${e.label} (${e.runs.length} ran${failed ? `, ${failed} failed` : ''}, ${e.next} to come)`
  }
  const note = zoneNote(e.task, e.at)
  const what = e.type === 'run' ? (e.run.state === 'missed' ? 'missed' : OUTCOMES[e.run.outcome].label.toLowerCase()) : 'next'
  return `${e.task.name} · ${who} · ${clockOf(e.at)} ${what}${note ? ` · ${note}` : ''}${e.task.enabled || e.type === 'run' ? '' : ' · paused'}`
}

/**
 * A dense task's day as one row: its name, then "every hour" and how many ran and are to come (on one line in the
 * agenda, two in a grid column). A failed run that day shows its mark.
 */
function DenseBody({ entry: e, wide }: { entry: Extract<CalendarEntry, { type: 'dense' }>; wide?: boolean }) {
  const failed = e.runs.find((r) => r.outcome === 'failed')
  const counts = [e.runs.length ? `${e.runs.length} ran` : '', e.next ? `${e.next} to come` : ''].filter(Boolean).join(' · ')
  const label = (
    <span className="shrink-0 rounded-sm bg-level-3 px-1 text-tiny text-fg-tertiary" data-testid="dense-label">
      {e.label}
    </span>
  )
  const name = (
    <>
      <Repeat aria-hidden className="size-3.5 shrink-0 text-fg-tertiary" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 truncate text-fg-secondary">{e.task.name}</span>
      {failed && <OutcomeIcon run={failed} />}
    </>
  )
  if (wide)
    return (
      <>
        {name}
        {label}
        <span className="shrink-0 text-micro text-fg-quaternary max-sm:hidden">{counts}</span>
      </>
    )
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
      <span className="flex min-w-0 items-center gap-1.5">{name}</span>
      <span className="flex min-w-0 items-center gap-1.5 pl-5">
        {label}
        <span className="truncate text-tiny text-fg-quaternary">{counts}</span>
      </span>
    </span>
  )
}

/** One row of a day: time, what became of it (or that it's still to come), the task's name and employee. */
function Entry({ entry: e, onOpen, wide }: { entry: CalendarEntry; onOpen(id: string): void; wide?: boolean }) {
  const paused = e.type !== 'run' && !e.task.enabled
  const style = { '--emp': hueFor(e.task.employee.name) } as CSSProperties
  return (
    <button
      type="button"
      data-testid={e.type === 'dense' ? 'calendar-dense' : 'calendar-entry'}
      data-kind={e.type}
      data-task={e.task.id}
      title={entryTitle(e)}
      onClick={() => onOpen(e.task.id)}
      style={style}
      className={cn(
        'flex w-full min-w-0 items-center gap-1.5 rounded-sm border-l-2 border-l-[var(--emp)] bg-level-2 px-1.5 py-0.5 text-left text-micro transition-quick hover:bg-accent',
        paused && 'border-dashed opacity-60',
        wide && 'h-9 gap-2 rounded-md px-3 text-mini',
      )}
    >
      {e.type === 'dense' ? (
        <DenseBody entry={e} wide={wide} />
      ) : (
        <>
          <span className="shrink-0 text-fg-tertiary tabular-nums">{clockOf(e.at)}</span>
          {e.type === 'run' ? (
            <OutcomeIcon run={e.run} />
          ) : paused ? (
            <Pause role="img" aria-label="Paused" className="size-3.5 shrink-0 text-[var(--status-paused)]" strokeWidth={1.75} />
          ) : (
            <Clock role="img" aria-label="Upcoming" className="size-3.5 shrink-0 text-fg-quaternary" strokeWidth={1.75} />
          )}
          <span className="min-w-0 flex-1 truncate text-fg-secondary">{e.task.name}</span>
          <ZoneMark task={e.task} at={e.at} />
        </>
      )}
      {wide && (
        <span className="flex shrink-0 items-center gap-1 text-fg-tertiary max-sm:hidden">
          <EmployeeAvatar name={e.task.employee.name} id={e.task.employee.id} className="size-3.5" />
          {e.task.employee.name}
        </span>
      )}
      {wide && <EmployeeAvatar name={e.task.employee.name} id={e.task.employee.id} className="size-3.5 sm:hidden" />}
    </button>
  )
}

function DayHeading({ day, now, className }: { day: Date; now: number; className?: string }) {
  const today = isToday(day, now)
  return (
    <span className={cn('flex items-baseline gap-1 text-micro text-fg-tertiary', className)}>
      <span>{WEEKDAYS[(day.getDay() + 6) % 7]}</span>
      <span
        className={cn(
          'inline-flex min-w-5 items-center justify-center rounded-full px-1 font-medium tabular-nums',
          today ? 'bg-primary text-primary-foreground' : 'text-fg-secondary',
        )}
        aria-current={today ? 'date' : undefined}
      >
        {day.getDate()}
      </span>
    </span>
  )
}

function WeekGrid({
  days,
  byDay,
  now,
  onOpen,
}: {
  days: Date[]
  byDay: Map<string, CalendarEntry[]>
  now: number
  onOpen(id: string): void
}) {
  return (
    <div className="grid flex-1 grid-cols-7 divide-x" data-testid="calendar-week">
      {days.map((d) => {
        const entries = byDay.get(dayKey(d)) ?? []
        return (
          <section
            key={dayKey(d)}
            aria-label={d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
            data-testid="calendar-day"
            data-day={dayKey(d)}
            className={cn('flex min-w-0 flex-col', isToday(d, now) && 'bg-level-1')}
          >
            <DayHeading day={d} now={now} className="sticky top-0 z-10 border-b bg-background px-2 py-1.5" />
            <div className="flex min-w-0 flex-col gap-1 p-1.5">
              {entries.map((e) => (
                <Entry key={e.key} entry={e} onOpen={onOpen} />
              ))}
            </div>
          </section>
        )
      })}
    </div>
  )
}

function MonthGrid({
  anchor,
  days,
  byDay,
  now,
  onOpen,
  onDay,
}: {
  anchor: Date
  days: Date[]
  byDay: Map<string, CalendarEntry[]>
  now: number
  onOpen(id: string): void
  onDay(d: Date): void
}) {
  return (
    <div data-testid="calendar-month">
      <div className="grid grid-cols-7 border-b">
        {WEEKDAYS.map((w) => (
          <span key={w} className="px-2 py-1.5 text-micro text-fg-tertiary">
            {w}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {days.map((d) => {
          const entries = byDay.get(dayKey(d)) ?? []
          const more = entries.length - MONTH_CELL_ROWS
          return (
            <section
              key={dayKey(d)}
              aria-label={d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
              data-testid="calendar-day"
              data-day={dayKey(d)}
              className={cn(
                'flex min-h-28 min-w-0 flex-col gap-1 border-r border-b p-1.5 [&:nth-child(7n)]:border-r-0',
                d.getMonth() !== anchor.getMonth() && 'bg-level-1/60 [&>*]:opacity-60',
                isToday(d, now) && 'bg-level-1',
              )}
            >
              <DayHeading day={d} now={now} className="[&>span:first-child]:hidden" />
              {entries.slice(0, more > 0 ? MONTH_CELL_ROWS - 1 : MONTH_CELL_ROWS).map((e) => (
                <Entry key={e.key} entry={e} onOpen={onOpen} />
              ))}
              {more > 0 && (
                <button
                  type="button"
                  onClick={() => onDay(d)}
                  className="self-start rounded-sm px-1.5 text-micro text-fg-tertiary hover:text-foreground"
                >
                  +{more + 1} more
                </button>
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}

/** On phones: the days that have something, one after another. */
function Agenda({
  days,
  byDay,
  now,
  onOpen,
}: {
  days: Date[]
  byDay: Map<string, CalendarEntry[]>
  now: number
  onOpen(id: string): void
}) {
  if (!days.length) return <EmptyState text="Nothing scheduled in these days." />
  return (
    <div data-testid="calendar-agenda" className="pb-6">
      {days.map((d) => (
        <section key={dayKey(d)} data-testid="agenda-day" data-day={dayKey(d)}>
          <h3 className="flex items-center gap-2 border-b bg-level-1 px-4 py-1.5 text-micro font-medium text-fg-tertiary">
            {d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
            {isToday(d, now) && <span className="text-[#828fff]">Today</span>}
          </h3>
          <div className="flex flex-col gap-1 px-2 py-1.5">
            {(byDay.get(dayKey(d)) ?? []).map((e) => (
              <Entry key={e.key} entry={e} onOpen={onOpen} wide />
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

/**
 * The Schedules calendar: a week (default) or a month of every task's times, still to come from its cron
 * in its time zone, and its firings with what became of them. Times are the viewer's; a globe marks a task
 * in another zone. A task that runs more than a few times a day is one row per day. Phones get an agenda.
 */
export function ScheduleCalendar({
  tasks,
  employeeId,
  mode,
  anchor,
  onNavigate,
  onOpen,
  version,
}: {
  /** The tasks to show (already filtered); their order doesn't matter. */
  tasks: ScheduledTask[]
  /** Changes when the page's list reloads, so the calendar does too. */
  version?: unknown
  employeeId: string | null
  mode: CalendarMode
  anchor: Date
  onNavigate(mode: CalendarMode, anchor: Date | null): void
  onOpen(taskId: string): void
}) {
  const mobile = useIsMobile()
  const range = useMemo(() => rangeOf(mode, anchor), [mode, anchor])
  const { from, to } = rangeQuery(range)
  const data = useLoad((a) => a.scheduleOccurrences({ from, to, ...(employeeId ? { employeeId } : {}) }), [from, to, employeeId])
  useLiveReload(['records:scheduled_task'], data.reload, undefined, 500)
  // After a change on the page (run now, pause, a new task), the list reloads: follow it.
  const seen = useRef(version)
  useEffect(() => {
    if (seen.current === version) return
    seen.current = version
    data.reload()
  }, [version, data.reload])
  const now = Date.now()
  const byDay = useMemo(() => entriesByDay(data.data, tasks), [data.data, tasks])
  const shown = new Set(tasks.map((t) => t.id))
  const truncated = (data.data?.items ?? []).filter((x) => x.truncated && shown.has(x.taskId))
  // By the period, not the days on screen: January's grid may start in December's last week, with today in it.
  const todayShown = rangeTitle(mode, anchor) === rangeTitle(mode, new Date(now))

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-1.5 md:px-6" data-testid="calendar-toolbar">
        <Button size="sm" variant="secondary" disabled={todayShown} onClick={() => onNavigate(mode, null)}>
          Today
        </Button>
        <span className="flex items-center">
          <Button size="icon-sm" variant="ghost" aria-label="Previous" onClick={() => onNavigate(mode, shift(mode, anchor, -1))}>
            <ChevronLeft />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label="Next" onClick={() => onNavigate(mode, shift(mode, anchor, 1))}>
            <ChevronRight />
          </Button>
        </span>
        <h2 className="font-medium text-foreground" data-testid="calendar-title" aria-live="polite">
          {rangeTitle(mode, anchor)}
        </h2>
        <span className="text-micro text-fg-quaternary max-md:hidden">Times in {browserTimezone()}</span>
        <div className="ml-auto flex items-center gap-1" role="tablist" aria-label="Calendar range">
          {(['week', 'month'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => onNavigate(m, anchor)}
              className={cn(
                'h-6 rounded-md border border-transparent px-2 text-mini text-fg-tertiary hover:text-foreground',
                mode === m && 'border-border bg-secondary text-foreground',
              )}
            >
              {m === 'week' ? 'Week' : 'Month'}
            </button>
          ))}
        </div>
      </div>
      {truncated.length > 0 && (
        <p className="border-b px-4 py-1.5 text-micro text-fg-tertiary md:px-6" data-testid="calendar-truncated">
          Showing only the first times of {truncated.map((x) => tasks.find((t) => t.id === x.taskId)?.name).join(', ')}: it runs
          more often than the calendar lists.
        </p>
      )}
      {data.error && !data.data ? (
        <ErrorState error={data.error} retry={data.reload} />
      ) : !data.data ? (
        <LoadingRows />
      ) : mobile ? (
        <Agenda days={agendaDays(range, byDay)} byDay={byDay} now={now} onOpen={onOpen} />
      ) : mode === 'week' ? (
        <WeekGrid days={range.days} byDay={byDay} now={now} onOpen={onOpen} />
      ) : (
        <MonthGrid
          anchor={anchor}
          days={range.days}
          byDay={byDay}
          now={now}
          onOpen={onOpen}
          onDay={(d) => onNavigate('week', startOfDay(d))}
        />
      )}
    </div>
  )
}
