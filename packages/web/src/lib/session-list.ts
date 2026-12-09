import type { SessionListItem, SessionSort, SessionStartedFrom } from '@mp/api'
import { STARTED_FROM as STARTED_FROM_LABEL } from '@/lib/glossary.ts'
import { DAY_GROUPS, dayGroup } from '@/lib/session-story.ts'
import { STATUS, STATUS_ORDER, type StatusKey, sessionStatusKey } from '@/lib/status.ts'

/** The Sessions page's sort orders, in the order the menu shows them. */
export const SORTS: { value: SessionSort; label: string }[] = [
  { value: 'activity', label: 'Recent activity' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
  { value: 'title', label: 'Title A–Z' },
]

/** "Started from" choices, in menu order, in the glossary's words. */
export const STARTED_FROM: { value: SessionStartedFrom; label: string }[] = (
  ['chat', 'procedure', 'trigger', 'handoff', 'session', 'manual', 'router'] as const
).map((value) => ({ value, label: STARTED_FROM_LABEL[value]! }))

export const isSort = (v: string | null): v is SessionSort => SORTS.some((s) => s.value === v)
export const isStartedFrom = (v: string | null): v is SessionStartedFrom => STARTED_FROM.some((s) => s.value === v)

const byte = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Compares two rows by a sort order (ties: newest first, then id, so the order is stable). */
export function compareSessions(sort: SessionSort): (a: SessionListItem, b: SessionListItem) => number {
  const key: Record<SessionSort, (a: SessionListItem, b: SessionListItem) => number> = {
    activity: (a, b) => byte(b.lastActivityAt, a.lastActivityAt),
    newest: (a, b) => byte(b.session.createdAt, a.session.createdAt),
    oldest: (a, b) => byte(a.session.createdAt, b.session.createdAt),
    title: (a, b) => a.session.data.title.localeCompare(b.session.data.title, undefined, { sensitivity: 'base' }),
  }
  return (a, b) => key[sort](a, b) || byte(b.session.createdAt, a.session.createdAt) || byte(a.session.id, b.session.id)
}

export type GroupBy = 'day' | 'status' | 'employee' | 'tree'

/** The Sessions page's groupings, in the order its switch shows them. */
export const GROUP_BYS: { value: GroupBy; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'status', label: 'Status' },
  { value: 'employee', label: 'Employee' },
  { value: 'tree', label: 'Tree' },
]
/** The day grouping's first group: sessions being worked on or waiting, whatever day they started. */
export const IN_PROGRESS = 'In progress'
const LIVE: StatusKey[] = ['running', 'queued', 'paused', 'suspended', 'waiting']

export const isGroupBy = (v: string | null): v is GroupBy => GROUP_BYS.some((g) => g.value === v)

export interface SessionGroup {
  key: string
  label: string
  status?: StatusKey
  rows: SessionListItem[]
}

/**
 * Groups rows and sorts them. Groups keep their order (Today, Yesterday, Earlier; status order; employee
 * name); rows inside a group follow `sort`. Days go by the last activity (by when it started for the
 * newest and oldest sorts, oldest day first for oldest). Trees are ordered by their latest activity,
 * and rows inside a tree by depth, then `sort`.
 */
export function groupSessions(
  rows: SessionListItem[],
  by: GroupBy,
  sort: SessionSort = 'activity',
  now: number = Date.now(),
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>()
  const cmp = compareSessions(sort)
  if (by === 'day') {
    const when = (r: SessionListItem) => (sort === 'newest' || sort === 'oldest' ? r.session.createdAt : r.lastActivityAt)
    for (const r of rows) {
      // What's being worked on or waits on someone comes first, whatever day it started.
      const open = LIVE.includes(sessionStatusKey(r.session.data.status, r.runState))
      const day = open ? IN_PROGRESS : dayGroup(when(r), now)
      if (!groups.has(day)) groups.set(day, { key: day, label: day, rows: [] })
      groups.get(day)!.rows.push(r)
    }
    const order = [IN_PROGRESS, ...(sort === 'oldest' ? [...DAY_GROUPS].reverse() : DAY_GROUPS)]
    const list = order.flatMap((d) => (groups.has(d) ? [groups.get(d)!] : []))
    for (const g of list) g.rows.sort(cmp)
    return list
  }
  for (const r of rows) {
    // A suspended run and a waiting session read the same ("Waiting"), so they share a group.
    const shown = sessionStatusKey(r.session.data.status, r.runState)
    const status: StatusKey = shown === 'suspended' ? 'waiting' : shown
    const key = by === 'status' ? status : by === 'employee' ? r.employee.id : r.session.data.rootId
    const label =
      by === 'status'
        ? STATUS[status].label
        : by === 'employee'
          ? r.employee.name
          : (rows.find((x) => x.session.id === key)?.session.data.title ?? 'Tree')
    if (!groups.has(key)) groups.set(key, { key, label, ...(by === 'status' ? { status } : {}), rows: [] })
    groups.get(key)!.rows.push(r)
  }
  const list = [...groups.values()]
  if (by === 'tree') {
    const latest = (g: SessionGroup) => g.rows.reduce((m, r) => (r.lastActivityAt > m ? r.lastActivityAt : m), '')
    list.sort((a, b) => byte(latest(b), latest(a)) || a.label.localeCompare(b.label))
    for (const g of list) g.rows.sort((a, b) => a.session.data.depth - b.session.data.depth || cmp(a, b))
    return list
  }
  if (by === 'status') list.sort((a, b) => STATUS_ORDER.indexOf(a.status!) - STATUS_ORDER.indexOf(b.status!))
  else list.sort((a, b) => a.label.localeCompare(b.label))
  for (const g of list) g.rows.sort(cmp)
  return list
}
