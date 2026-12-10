import type { ScheduledTask, ScheduleOccurrences, ScheduleRunMark } from '@mp/api'

/**
 * The Schedules calendar (docs/spec.md#web-ui): ranges, navigation and the entries of each day. Days are
 * the viewer's days (the browser's time zone); weeks start on Monday.
 */

export type CalendarMode = 'week' | 'month'

/** More entries of one task on one day than this collapse into one "every hour" row. */
export const DENSE_PER_DAY = 6

/** `YYYY-MM-DD` of a local day. */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** The local midnight a `YYYY-MM-DD` names, or null. */
export function parseDay(key: string | null | undefined): Date | null {
  const m = key ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(key) : null
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return d.getMonth() === Number(m[2]) - 1 ? d : null
}

export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

/** The Monday of `d`'s week. */
export function startOfWeek(d: Date): Date {
  return addDays(startOfDay(d), -((d.getDay() + 6) % 7))
}

export interface CalendarRange {
  /** The first day shown (local midnight). */
  from: Date
  /** The day after the last one shown (local midnight): the range is `[from, to)`. */
  to: Date
  /** Every day shown, in order. */
  days: Date[]
}

/**
 * What a mode shows around `anchor`: its week (Monday to Sunday), or its month padded to whole weeks
 * (at most six, 42 days).
 */
export function rangeOf(mode: CalendarMode, anchor: Date): CalendarRange {
  const from = mode === 'week' ? startOfWeek(anchor) : startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1))
  const end =
    mode === 'week' ? addDays(from, 7) : addDays(startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0)), 7)
  const days: Date[] = []
  for (let d = from; d < end; d = addDays(d, 1)) days.push(d)
  return { from, to: end, days }
}

/** The anchor a step back (-1) or forward (1) moves to: a week, or a month (on its 1st). */
export function shift(mode: CalendarMode, anchor: Date, by: -1 | 1): Date {
  if (mode === 'week') return addDays(startOfDay(anchor), 7 * by)
  return new Date(anchor.getFullYear(), anchor.getMonth() + by, 1)
}

/** `Dec 7 – 13, 2026`, `Nov 30 – Dec 6, 2026` or `December 2026`. */
export function rangeTitle(mode: CalendarMode, anchor: Date): string {
  if (mode === 'month') return anchor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
  const from = startOfWeek(anchor)
  const last = addDays(from, 6)
  const month = (d: Date) => d.toLocaleDateString('en-US', { month: 'short' })
  const tail = from.getFullYear() === last.getFullYear() ? '' : `, ${from.getFullYear()}`
  return from.getMonth() === last.getMonth() && !tail
    ? `${month(from)} ${from.getDate()} – ${last.getDate()}, ${last.getFullYear()}`
    : `${month(from)} ${from.getDate()}${tail} – ${month(last)} ${last.getDate()}, ${last.getFullYear()}`
}

/** `09:00`, a time in the viewer's time zone. */
export function clockOf(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The schedule in words without its time zone: `every hour`, `every weekday 09:00`. */
export function everyLabel(t: ScheduledTask): string {
  const suffix = ` ${t.timezone}`
  return t.description.endsWith(suffix) ? t.description.slice(0, -suffix.length) : t.description
}

/** One thing on a day: a time a task is still to fire, or a firing and its outcome. */
export type CalendarItem =
  | { type: 'next'; task: ScheduledTask; at: string }
  | { type: 'run'; task: ScheduledTask; at: string; run: ScheduleRunMark }

/** One row of a day: an item, or a dense task's items on that day as one row. */
export type CalendarEntry =
  | (CalendarItem & { key: string })
  | { type: 'dense'; key: string; task: ScheduledTask; at: string; label: string; next: number; runs: ScheduleRunMark[] }

/**
 * The entries of each day (by `dayKey`), in time order, for the tasks shown (`tasks`: already filtered).
 * A task with more than `DENSE_PER_DAY` items on some day is one `dense` row on every day it has items, at its first
 * time there: a day it runs fewer times (the rest of today, the edge of the range) is still one row, not a row per hour.
 */
export function entriesByDay(data: ScheduleOccurrences | undefined, tasks: ScheduledTask[]): Map<string, CalendarEntry[]> {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const days = new Map<string, Map<string, CalendarItem[]>>()
  const put = (item: CalendarItem) => {
    const key = dayKey(new Date(item.at))
    const day = days.get(key) ?? new Map<string, CalendarItem[]>()
    days.set(key, day)
    const list = day.get(item.task.id) ?? []
    day.set(item.task.id, list)
    list.push(item)
  }
  for (const x of data?.items ?? []) {
    const task = byId.get(x.taskId)
    if (!task) continue
    for (const run of x.runs) put({ type: 'run', task, at: run.at, run })
    for (const at of x.occurrences) put({ type: 'next', task, at })
  }
  const dense = new Set<string>()
  for (const perTask of days.values()) for (const [taskId, items] of perTask) if (items.length > DENSE_PER_DAY) dense.add(taskId)
  const out = new Map<string, CalendarEntry[]>()
  for (const [key, perTask] of days) {
    const entries: CalendarEntry[] = []
    for (const [taskId, items] of perTask) {
      items.sort((a, b) => a.at.localeCompare(b.at))
      if (dense.has(taskId)) {
        const task = items[0]!.task
        entries.push({
          type: 'dense',
          key: `${taskId}:${key}`,
          task,
          at: items[0]!.at,
          label: everyLabel(task),
          next: items.filter((i) => i.type === 'next').length,
          runs: items.flatMap((i) => (i.type === 'run' ? [i.run] : [])),
        })
      } else for (const i of items) entries.push({ ...i, key: `${taskId}:${i.type}:${i.at}` })
    }
    out.set(
      key,
      entries.sort((a, b) => a.at.localeCompare(b.at) || a.task.name.localeCompare(b.task.name)),
    )
  }
  return out
}

/** Whether a day is today. */
export const isToday = (d: Date, now: number = Date.now()) => dayKey(d) === dayKey(new Date(now))

/** The days of a range that have entries, for the agenda. */
export function agendaDays(range: CalendarRange, byDay: Map<string, CalendarEntry[]>): Date[] {
  return range.days.filter((d) => (byDay.get(dayKey(d))?.length ?? 0) > 0)
}

/** The ISO bounds of a range, for the API. */
export const rangeQuery = (r: CalendarRange) => ({ from: r.from.toISOString(), to: r.to.toISOString() })
