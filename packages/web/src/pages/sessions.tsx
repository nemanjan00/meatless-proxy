import type { ApiRecord, ContactData, ProjectData, SessionListItem, SessionListQuery } from '@mp/api'
import { CalendarDays, GitFork, ListChecks, Repeat, Search, Workflow, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { FilterBar } from '@/components/filter-bar.tsx'
import { Page } from '@/components/page.tsx'
import { TermHint } from '@/components/term.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { AvatarPair, WhoAsked } from '@/components/session-story.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { formatDateTime, formatTokens, pluralize, timeAgo } from '@/lib/format.ts'
import { CONCEPTS } from '@/lib/glossary.ts'
import {
  GROUP_BYS,
  groupSessions,
  IN_PROGRESS,
  isGroupBy,
  isSort,
  isStartedFrom,
  SORTS,
  STARTED_FROM,
} from '@/lib/session-list.ts'
import { statusSentence } from '@/lib/session-story.ts'
import { type StatusKey, sessionStatusKey } from '@/lib/status.ts'
import { cn } from '@/lib/utils.ts'

export { groupSessions } from '@/lib/session-list.ts'

const FILTERS: { key: string; label: string; hint: string; statuses?: StatusKey[] }[] = [
  { key: 'all', label: 'All', hint: 'Everything, newest activity first' },
  {
    key: 'working',
    label: 'Working',
    hint: 'Being worked on now, about to start, or paused',
    statuses: ['running', 'queued', 'paused'],
  },
  {
    key: 'waiting',
    label: 'Waiting',
    hint: 'Waiting for a person, a review or another session',
    statuses: ['suspended', 'waiting'],
  },
  { key: 'done', label: 'Done', hint: 'Finished, failed or stopped', statuses: ['completed', 'failed', 'cancelled'] },
  { key: 'contexts', label: 'Ongoing', hint: CONCEPTS.ongoing.explain },
]
/** Old links: `?filter=live` is Working and Waiting together. */
const LIVE_STATUSES: StatusKey[] = ['running', 'suspended', 'waiting', 'paused', 'queued']

/** Rows per request; "Load more" asks for the next page. */
export const SESSIONS_PAGE = 50
/** URL parameters the filter bar owns ("Clear filters" removes them). */
const FILTER_PARAMS = ['employee', 'project', 'requester', 'origin', 'retired', 'background', 'q']
const ALL = 'all'

export function SessionRow({ row, indent = 0 }: { row: SessionListItem; indent?: number }) {
  const s = row.session.data
  const status = sessionStatusKey(s.status, row.runState)
  const loop = s.meta?.loop as { index: number; of: number } | undefined
  const { handle } = useEmployees()
  const activity = row.lastActivityAt ?? row.session.updatedAt
  const sentence = statusSentence(status, { outcome: row.outcome, lastActivityAt: activity })
  return (
    <Link
      to={`/sessions/${row.session.id}`}
      className="group flex min-h-13 min-w-0 items-center gap-3 py-2 pr-4 transition-quick [--row-pad:16px] hover:bg-secondary sm:pr-6 sm:[--row-pad:24px]"
      style={{ paddingLeft: `calc(var(--row-pad) + ${indent * 20}px)` }}
      data-testid="session-row"
    >
      <StatusIcon status={status} className="self-start" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 truncate font-medium text-fg-secondary group-hover:text-foreground"
            data-testid="session-title"
          >
            {s.title}
          </span>
          {loop && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border px-1 text-tiny text-fg-tertiary">
              <Repeat className="size-3" />
              {loop.index + 1}/{loop.of}
            </span>
          )}
          {row.project && (
            <span
              className="hidden max-w-40 shrink-0 truncate rounded-sm border px-1 text-tiny text-fg-tertiary md:inline"
              data-testid="session-project"
            >
              {row.project.name}
            </span>
          )}
        </span>
        <span className="line-clamp-2 min-w-0 text-micro text-fg-tertiary sm:truncate" data-testid="session-story">
          <WhoAsked requester={row.requester} employee={row.employee} place={row.place} startedFrom={row.startedFrom} />
          <span className="text-fg-quaternary"> · </span>
          <span data-testid="session-status-text">
            <span className="text-fg-secondary">{sentence.lead}</span>
            {sentence.rest && <span data-testid="session-outcome"> — {sentence.rest}</span>}
          </span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-3 self-start pt-0.5 text-micro text-fg-tertiary sm:gap-4">
        {row.children > 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="hidden items-center gap-1 tabular-nums sm:flex">
                <GitFork className="size-3.5" />
                {row.children}
              </span>
            </TooltipTrigger>
            <TooltipContent>{pluralize(row.children, 'session')} started from this one</TooltipContent>
          </Tooltip>
        )}
        {row.checklist && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="hidden items-center gap-1 tabular-nums sm:flex">
                <ListChecks className="size-3.5" />
                {row.checklist.done}/{row.checklist.total}
              </span>
            </TooltipTrigger>
            <TooltipContent>
              Checklist: {row.checklist.done} of {row.checklist.total} done
            </TooltipContent>
          </Tooltip>
        )}
        <AvatarPair requester={row.requester} employee={row.employee} />
        <Tooltip>
          <TooltipTrigger asChild>
            <time dateTime={activity} className="w-8 text-right text-fg-quaternary tabular-nums">
              {timeAgo(activity)}
            </time>
          </TooltipTrigger>
          <TooltipContent className="text-micro">
            Last activity {formatDateTime(activity)}
            <div className="font-mono text-fg-tertiary">
              @{handle(row.employee)}#{s.slug} · {formatTokens(row.tokens.total)} tokens
            </div>
          </TooltipContent>
        </Tooltip>
      </span>
    </Link>
  )
}

/** A compact select for the filter bar. */
function BarSelect({
  label,
  value,
  onChange,
  options,
  className,
}: {
  label: string
  value: string
  onChange(v: string): void
  options: { value: string; label: ReactNode }[]
  className?: string
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={label}
        className={cn('h-7 max-w-52 gap-1.5 px-2 text-mini data-[size=sm]:h-7', value !== ALL && 'text-foreground', className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The "Requested by" filter: a contact picker, or the picked person with a clear button. */
function RequesterFilter({ id, onChange }: { id: string | null; onChange(id: string | null): void }) {
  const contact = useLoad(
    (api) => (id ? api.getRecord<ContactData>('contact', id).catch(() => null) : Promise.resolve(null)),
    [id],
  )
  if (!id)
    return (
      <RecordPicker
        kinds={['contact']}
        filter={(r) => (r.data as ContactData).kind !== 'ai'}
        onPick={(o) => onChange(o.id)}
        placeholder="Requested by…"
        className="w-36"
      />
    )
  const name = contact.data?.data.name ?? '…'
  return (
    <span className="inline-flex h-7 items-center gap-1.5 rounded-md border border-input pr-1 pl-1.5 text-mini text-foreground">
      <PersonAvatar name={name} contactId={id} className="size-4" />
      <span className="max-w-28 truncate">{name}</span>
      <button
        type="button"
        aria-label="Clear requested by"
        onClick={() => onChange(null)}
        className="rounded-sm p-0.5 text-fg-tertiary hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </span>
  )
}

export function SessionsPage() {
  const [params, setParams] = useSearchParams()
  const filter = params.get('filter') ?? 'all'
  const groupParam = params.get('group')
  const groupBy = isGroupBy(groupParam) ? groupParam : 'day'
  const sortParam = params.get('sort')
  const sort = isSort(sortParam) ? sortParam : 'activity'
  const originParam = params.get('origin')
  const origin = isStartedFrom(originParam) ? originParam : null
  const projectId = params.get('project')
  const requesterId = params.get('requester')
  const showRetired = params.get('retired') === '1'
  // Intakes and ongoing sessions are hidden unless asked for, or unless the view is about them.
  const backgroundAsked = params.get('background') === '1'
  const showBackground = backgroundAsked || filter === 'contexts' || origin === 'router'
  const [text, setText] = useState(params.get('q') ?? '')
  const { employees, currentId } = useEmployees()
  // The page's own ?employee= wins; without it the list follows the sidebar's employee switcher.
  const employeeValue = params.get('employee') ?? currentId ?? ALL
  const employeeId = employeeValue === ALL ? undefined : employeeValue
  const [pages, setPages] = useState(1)
  // Idle and finished sessions load only when asked: most of the list, and rarely what someone opens Sessions for.
  // In the URL (?idle=1), so a link or a reload keeps them shown.
  const showRest = params.get('idle') === '1'
  const setShowRest = (on: boolean) => update({ idle: on ? '1' : null })

  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params)
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k)
      else next.set(k, v)
    }
    setParams(next, { replace: true })
  }
  const set = (k: string, v: string) => update({ [k]: v })

  // The search box writes ?q= after a short pause, so the URL keeps the whole filter.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((params.get('q') ?? '') !== text) update({ q: text || null })
    }, 250)
    return () => clearTimeout(t)
  })

  const query: SessionListQuery = {
    ...(employeeId ? { employeeId } : {}),
    ...(text ? { text } : {}),
    ...(projectId ? { projectId } : {}),
    ...(requesterId ? { requesterId } : {}),
    ...(origin ? { origin } : {}),
    sort,
    ...(showRetired ? { excludeRoles: 'none' } : {}),
    ...(showBackground ? {} : { background: 'hide' as const }),
  }
  const queryKey = JSON.stringify(query)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new filter starts from the first page again
  useEffect(() => setPages(1), [queryKey, filter])
  // The rest is needed outright for the filters that are about it.
  const restWanted = showRest || filter === 'done' || filter === 'contexts'
  // Sessions being worked on now: few, always loaded, kept live.
  const working = useLoad((api) => api.listSessions({ ...query, live: true, limit: 200 }), [queryKey])
  useLiveReload(['now', 'records:session'], working.reload, ['run.state', 'record.changed'], 600)
  // Everything else, a page at a time and only once asked for; its count alone otherwise.
  const rest = useLoad(
    async (api) => {
      if (!restWanted) {
        const head = await api.listSessions({ ...query, limit: 1 })
        return { items: [], total: head.total }
      }
      // The tab's filter goes to the server, so each page is full of what the tab shows (filtering a mixed page
      // here showed one done session, then none, then a few).
      const tabQuery: SessionListQuery = {
        ...query,
        ...(filter === 'done' ? { status: 'done,abandoned' } : {}),
        ...(filter === 'contexts' ? { contexts: true } : {}),
      }
      const all = await Promise.all(
        Array.from({ length: pages }, (_, i) =>
          api.listSessions({ ...tabQuery, limit: SESSIONS_PAGE, offset: i * SESSIONS_PAGE }),
        ),
      )
      const seen = new Set<string>()
      const items = all.flatMap((p) => p.items).filter((r) => !seen.has(r.session.id) && seen.add(r.session.id))
      return { items, total: all[0]?.total ?? 0 }
    },
    [queryKey, pages, restWanted, filter],
  )
  useLiveReload(['records:session'], rest.reload, ['record.changed'], 10_000)
  const list = {
    data:
      working.data && rest.data
        ? (() => {
            // Done and Contexts are the server's lists as they are; the others put what's being worked on first.
            if (filter === 'done' || filter === 'contexts') return { items: rest.data.items, total: rest.data.total, working: 0 }
            const live = new Set(working.data.items.map((r) => r.session.id))
            return {
              items: [...working.data.items, ...rest.data.items.filter((r) => !live.has(r.session.id))],
              total: rest.data.total,
              working: working.data.items.length,
            }
          })()
        : undefined,
    error: working.error ?? rest.error,
    loading: working.loading || rest.loading,
    reload: () => {
      working.reload()
      rest.reload()
    },
  }
  const projects = useLoad((api) => api.listRecords<ProjectData>('project', { orderBy: 'name', dir: 'asc', limit: 200 }), [])

  const rows = useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter)
    return (list.data?.items ?? []).filter((r) => {
      if (filter === 'contexts') return r.session.data.meta?.context === true
      const statuses = filter === 'live' ? LIVE_STATUSES : f?.statuses
      if (!statuses) return true
      return statuses.includes(sessionStatusKey(r.session.data.status, r.runState))
    })
  }, [list.data, filter])
  const groups = useMemo(() => groupSessions(rows, groupBy, sort), [rows, groupBy, sort])
  const loaded = list.data?.items.length ?? 0
  const total = list.data?.total ?? 0
  const hasMore = restWanted && loaded < total
  const hiddenRest = restWanted ? 0 : Math.max(0, total - (list.data?.working ?? 0))
  const filtersSet = FILTER_PARAMS.some((k) => params.has(k)) || !!text
  const clearFilters = () => {
    setText('')
    update({ ...Object.fromEntries(FILTER_PARAMS.map((k) => [k, null])), filter: null })
  }
  const count = filter === 'all' || filter === 'done' || filter === 'contexts' ? total : rows.length

  const projectOptions = [
    { value: ALL, label: 'All projects' },
    ...(projects.data?.items ?? []).map((p: ApiRecord<ProjectData>) => ({ value: p.id, label: p.data.name })),
  ]
  if (projectId && !projectOptions.some((o) => o.value === projectId)) projectOptions.push({ value: projectId, label: projectId })

  return (
    <Page
      title="Sessions"
      icon={<Workflow />}
      filters={
        <div className="flex w-full min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="-mx-1 flex max-w-full items-center gap-0.5 overflow-x-auto px-1" role="tablist" aria-label="Show">
              {FILTERS.map((f) => (
                <Tooltip key={f.key}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filter === f.key || (filter === 'live' && f.key === 'working')}
                      onClick={() => set('filter', f.key)}
                      className={cn(
                        'h-6 shrink-0 rounded-md border border-transparent px-2 text-fg-tertiary transition-quick hover:text-foreground',
                        filter === f.key && 'border-border bg-secondary text-foreground',
                      )}
                    >
                      {f.label}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{f.hint}</TooltipContent>
                </Tooltip>
              ))}
            </div>
            <div className="flex items-center gap-3 sm:ml-auto">
              <div className="flex items-center gap-1.5 text-micro text-fg-tertiary">
                Sort
                <BarSelect
                  label="Sort"
                  value={sort}
                  onChange={(v) => update({ sort: v === 'activity' ? null : v })}
                  options={SORTS}
                  className="text-foreground"
                />
              </div>
              <div className="flex items-center gap-1 text-micro text-fg-tertiary">
                <span className="hidden sm:inline">Group by</span>
                {GROUP_BYS.map((g) => (
                  <button
                    key={g.value}
                    type="button"
                    onClick={() => update({ group: g.value === 'day' ? null : g.value })}
                    aria-pressed={groupBy === g.value}
                    className={cn(
                      'h-6 rounded-md px-1.5 hover:text-foreground',
                      groupBy === g.value && 'bg-secondary text-foreground',
                    )}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <FilterBar
            testId="session-filters"
            search={
              <div className="relative w-full sm:w-56">
                <Search className="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
                <Input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Search sessions"
                  aria-label="Search sessions"
                  className="h-7 pl-7 text-mini"
                />
              </div>
            }
            active={FILTER_PARAMS.filter((k) => k !== 'q' && params.has(k)).length}
            onClear={clearFilters}
            searching={!!text}
            end={
              <span className="text-micro text-fg-quaternary tabular-nums" data-testid="session-count">
                {list.data ? pluralize(count, 'session') : ''}
              </span>
            }
          >
            <BarSelect
              label="Employee"
              value={employeeValue}
              onChange={(v) => set('employee', v)}
              options={[
                { value: ALL, label: 'All employees' },
                ...employees.map((e) => ({
                  value: e.id,
                  label: (
                    <>
                      <EmployeeAvatar name={e.data.name} className="size-3.5" />
                      {e.data.name}
                    </>
                  ),
                })),
              ]}
            />
            <BarSelect
              label="Project"
              value={projectId ?? ALL}
              onChange={(v) => update({ project: v === ALL ? null : v })}
              options={projectOptions}
            />
            <RequesterFilter id={requesterId} onChange={(id) => update({ requester: id })} />
            <BarSelect
              label="Started from"
              value={origin ?? ALL}
              onChange={(v) => update({ origin: v === ALL ? null : v })}
              options={[{ value: ALL, label: 'Started from anywhere' }, ...STARTED_FROM]}
            />
            <label htmlFor="sessions-background" className="flex h-7 items-center gap-1.5 text-micro text-fg-tertiary">
              <Checkbox
                id="sessions-background"
                checked={showBackground}
                disabled={filter === 'contexts' || origin === 'router'}
                onCheckedChange={(v) => update({ background: v === true ? '1' : null })}
                aria-label="Show background sessions"
              />
              Show background sessions
              <TermHint concept="background" />
            </label>
            {showBackground && (
              <label htmlFor="sessions-hide-retired" className="flex h-7 items-center gap-1.5 text-micro text-fg-tertiary">
                <Checkbox
                  id="sessions-hide-retired"
                  checked={!showRetired}
                  onCheckedChange={(v) => update({ retired: v === true ? null : '1' })}
                  aria-label="Hide old intakes"
                />
                Hide old intakes
                <TermHint concept="intake" />
              </label>
            )}
          </FilterBar>
        </div>
      }
    >
      {list.error && !list.data ? (
        <ErrorState error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <LoadingRows />
      ) : rows.length === 0 && !hasMore && !hiddenRest ? (
        filtersSet || filter !== 'all' ? (
          <EmptyState
            text="No sessions match these filters."
            action={
              <button type="button" className="text-[#828fff] hover:underline" onClick={clearFilters}>
                Clear filters
              </button>
            }
          />
        ) : (
          <EmptyState
            text="No sessions yet. When someone asks an employee for something, the work shows up here."
            action={
              <Link to="/chat" className="text-[#828fff] hover:underline">
                Ask an employee in Chat
              </Link>
            }
          />
        )
      ) : (
        <div className="pb-10">
          {groups.map((g) => (
            <section key={g.key} className="border-b last:border-b-0">
              <h2 className="sticky top-0 z-10 flex h-9 items-center gap-2 bg-level-1 px-4 text-micro font-medium text-fg-secondary sm:px-6">
                {g.status ? (
                  <StatusIcon status={g.status} tooltip={false} className="size-3.5" />
                ) : groupBy === 'day' ? (
                  g.key === IN_PROGRESS ? (
                    <StatusIcon status="running" tooltip={false} className="size-3.5" />
                  ) : (
                    <CalendarDays className="size-3.5 text-fg-tertiary" />
                  )
                ) : groupBy === 'employee' ? (
                  <EmployeeAvatar name={g.label} id={g.key} className="size-4" />
                ) : (
                  <GitFork className="size-3.5 text-fg-tertiary" />
                )}
                <span className="min-w-0 truncate">{g.label}</span>
                <span className="tabular-nums text-fg-quaternary">{g.rows.length}</span>
              </h2>
              {g.rows.map((r) => (
                <SessionRow key={r.session.id} row={r} indent={groupBy === 'tree' ? r.session.data.depth : 0} />
              ))}
            </section>
          ))}
          {hiddenRest > 0 && !['live', 'working', 'waiting'].includes(filter) && (
            <div className="flex justify-center py-3">
              <button
                type="button"
                onClick={() => setShowRest(true)}
                className="h-7 rounded-md border px-3 text-mini text-fg-secondary transition-quick hover:bg-secondary hover:text-foreground"
                data-testid="show-idle-sessions"
              >
                {rows.length === 0 ? 'Nothing is being worked on right now. ' : ''}Show earlier sessions ({hiddenRest})
              </button>
            </div>
          )}
          {hasMore && (
            <div className="flex justify-center py-3">
              <button
                type="button"
                onClick={() => setPages((p) => p + 1)}
                disabled={list.loading}
                className="h-7 rounded-md border px-3 text-mini text-fg-secondary transition-quick hover:bg-secondary hover:text-foreground disabled:opacity-50"
              >
                {list.loading ? 'Loading…' : `Load more (${loaded} of ${total})`}
              </button>
            </div>
          )}
        </div>
      )}
    </Page>
  )
}
