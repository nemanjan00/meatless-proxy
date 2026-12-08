import type { ApiClient, ApiRecord, ProjectData } from '@mp/api'
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderKanban, FolderOpen, Plus, Search } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { NewProjectDialog } from '@/components/new-project-dialog.tsx'
import { Page } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { Can } from '@/lib/auth.tsx'
import { plainDoc } from '@/lib/doclinks.ts'
import { timeAgo } from '@/lib/format.ts'
import { type FuzzyFieldsMatch, fuzzyMatchFields, highlightRuns } from '@/lib/fuzzy.ts'
import { useNames } from '@/lib/names.ts'
import {
  allGroupIds,
  buildProjectTree,
  groupLabelOf,
  type ProjectGroupNode,
  projectRepoPath,
  type TreeRow,
  visibleRows,
} from '@/lib/project-tree.ts'
import { isTypingTarget } from '@/lib/shortcuts.ts'
import { cn } from '@/lib/utils.ts'

/** Where each viewer's open and closed groups are kept. */
export const EXPANDED_KEY = 'mp.projects.expanded'
/** Above this many projects, only top-level groups start open. */
export const OPEN_ALL_UP_TO = 40
/** The server's largest page of records. */
const PAGE = 500

type Project = ApiRecord<ProjectData>

/** Every project, a page at a time (the server caps a page at 500). */
async function loadAllProjects(api: ApiClient): Promise<Project[]> {
  const out: Project[] = []
  for (;;) {
    const page = await api.listRecords<ProjectData>('project', { orderBy: 'name', dir: 'asc', limit: PAGE, offset: out.length })
    out.push(...page.items)
    if (!page.items.length || out.length >= page.total) return out
  }
}

function readExpanded(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

/** Which groups the viewer opened or closed, kept in this browser. Groups never touched follow the default. */
function useExpanded() {
  const [expanded, setState] = useState<Record<string, boolean>>(readExpanded)
  const set = useCallback((next: Record<string, boolean>) => {
    setState(next)
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(next))
    } catch {
      // Storage blocked or full: the tree still works for this visit.
    }
  }, [])
  return [expanded, set] as const
}

/** A text with its fuzzy-matched characters highlighted. */
function Highlighted({ text, positions }: { text: string; positions?: number[] }) {
  if (!positions?.length) return <>{text}</>
  return (
    <>
      {highlightRuns(text, positions).map((r, i) =>
        r.match ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity besides their order
          <mark key={i} className="bg-transparent font-medium text-primary">
            {r.text}
          </mark>
        ) : (
          r.text
        ),
      )}
    </>
  )
}

/** The fields a project is searched by, best first. */
const searchFields = (p: Project) => [
  { name: 'name', text: String(p.data.name ?? '') },
  { name: 'aliases', text: (p.data.aliases ?? []).join(' '), weight: 0.9 },
  { name: 'repo', text: projectRepoPath(p.data), weight: 0.8 },
  { name: 'description', text: plainDoc(String(p.data.description ?? '')), weight: 0.5 },
]

type Row = TreeRow<Project> | { type: 'result'; project: Project; match: FuzzyFieldsMatch; group: string }

/** The Projects list: a tree by repository group, with fuzzy search over names, aliases, descriptions and repositories. */
export function ProjectListPage({ title = 'Projects', basePath = '/projects' }: { title?: string; basePath?: string }) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [newOpen, setNewOpen] = useState(false)
  const [active, setActive] = useState(0)
  // Arrow keys were used: show the active row (search results always show it, so Enter has a target).
  const [navigated, setNavigated] = useState(false)
  const [expanded, setExpanded] = useExpanded()
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const list = useLoad((api) => loadAllProjects(api), [])
  // Projects show their lead, or "no lead": employees ask the lead for decisions.
  const leads = useLoad((api) => api.projectLeads(), [])
  useLiveReload(['records:project'], list.reload)
  const projects = list.data ?? []
  const names = useNames(projects.map((p) => String(p.data.description ?? '')))
  const tree = useMemo(() => buildProjectTree(projects), [projects])
  const searching = query.trim().length > 0

  const isOpen = useCallback(
    (node: ProjectGroupNode, level: number) => expanded[node.id] ?? (projects.length <= OPEN_ALL_UP_TO || level === 1),
    [expanded, projects.length],
  )
  const rows: Row[] = useMemo(() => {
    if (!searching) return visibleRows(tree, isOpen)
    return projects
      .flatMap((project) => {
        const match = fuzzyMatchFields(query, searchFields(project))
        return match ? [{ type: 'result' as const, project, match, group: groupLabelOf(tree, project.id) ?? '' }] : []
      })
      .sort((a, b) => b.match.score - a.match.score || String(a.project.data.name).localeCompare(String(b.project.data.name)))
  }, [searching, tree, isOpen, projects, query])
  const at = Math.min(active, Math.max(rows.length - 1, 0))

  // A new search starts at the best match.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on every query change
  useEffect(() => setActive(0), [query])

  // "/" focuses the search box from anywhere on the page.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const toggle = (node: ProjectGroupNode, open: boolean) => setExpanded({ ...expanded, [node.id]: open })
  const setAll = (open: boolean) => setExpanded(Object.fromEntries(allGroupIds(tree).map((id) => [id, open])))

  const focusRow = (i: number) => {
    setActive(i)
    setNavigated(true)
    listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`)?.focus()
  }
  const show = (i: number) =>
    listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`)?.scrollIntoView?.({ block: 'nearest' })
  const move = (i: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, i))
    setActive(next)
    setNavigated(true)
    show(next)
  }
  const open = (r: Row | undefined) => {
    if (!r) return
    if (r.type === 'group') toggle(r.node, !r.expanded)
    else navigate(`${basePath}/${r.project.id}`)
  }

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      move(navigated || searching ? at + (e.key === 'ArrowDown' ? 1 : -1) : 0)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (navigated || searching) open(rows[at])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (query) setQuery('')
      else e.currentTarget.blur()
    }
  }

  const onRowKey = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const r = rows[i]!
    const parentIndex = () => rows.findIndex((x) => x.type === 'group' && 'parent' in r && x.node.id === r.parent)
    switch (e.key) {
      case 'ArrowDown':
        focusRow(Math.min(rows.length - 1, i + 1))
        break
      case 'ArrowUp':
        focusRow(Math.max(0, i - 1))
        break
      case 'Home':
        focusRow(0)
        break
      case 'End':
        focusRow(rows.length - 1)
        break
      case 'ArrowRight':
        if (r.type === 'group' && !r.expanded) toggle(r.node, true)
        else if (r.type === 'group') focusRow(Math.min(rows.length - 1, i + 1))
        else return
        break
      case 'ArrowLeft':
        if (r.type === 'group' && r.expanded) toggle(r.node, false)
        else if (parentIndex() >= 0) focusRow(parentIndex())
        else return
        break
      case 'Enter':
      case ' ':
        open(r)
        break
      case 'Escape':
        searchRef.current?.focus()
        break
      default:
        return
    }
    e.preventDefault()
  }

  const rowProps = (i: number) => ({
    'data-row': i,
    tabIndex: i === at ? 0 : -1,
    'data-active': (searching || navigated) && i === at ? 'true' : undefined,
    id: `project-row-${i}`,
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => onRowKey(e, i),
    onFocus: () => setActive(i),
  })
  const rowClass =
    'group flex h-9 items-center gap-3 pr-6 outline-none hover:bg-secondary focus-visible:bg-secondary data-[active=true]:bg-secondary'
  const indent = (level: number) => ({ paddingLeft: `${24 + (level - 1) * 16}px` })

  const projectRow = (p: Project, i: number, level: number, extra: { match?: FuzzyFieldsMatch; group?: string } = {}) => {
    const { match } = extra
    // Highlights index the text as searched, so a matched description keeps its links unnamed.
    const description = match?.positions.description
      ? plainDoc(String(p.data.description ?? ''))
      : plainDoc(String(p.data.description ?? ''), (_k, id) => names.get(id))
    // The second text: the description, or the alias or repository that matched when the name didn't.
    let second: ReactNode = <Highlighted text={description} positions={match?.positions.description} />
    if (match && match.best !== 'name' && match.best !== 'description') {
      const text = match.best === 'aliases' ? (p.data.aliases ?? []).join(' ') : projectRepoPath(p.data)
      second = <Highlighted text={text} positions={match.positions[match.best]} />
    }
    const lead = leads.data?.leads[p.id]
    return (
      <Link
        key={p.id}
        to={`${basePath}/${p.id}`}
        role={searching ? 'option' : 'treeitem'}
        aria-level={searching ? undefined : level}
        aria-selected={searching ? i === at : undefined}
        className={rowClass}
        style={indent(level)}
        data-testid="record-row"
        {...rowProps(i)}
      >
        <span className="text-fg-tertiary [&_svg]:size-4">
          <FolderKanban />
        </span>
        <span className="shrink-0 truncate text-fg-secondary group-hover:text-foreground" data-testid="project-row-name">
          <Highlighted text={String(p.data.name ?? p.id)} positions={match?.positions.name} />
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-tertiary">{second}</span>
        {extra.group && (
          <span className="hidden shrink-0 truncate text-micro text-fg-quaternary md:inline" data-testid="project-row-group">
            {extra.group}
          </span>
        )}
        {leads.data && (
          <span className="hidden shrink-0 text-micro text-fg-tertiary sm:inline" data-testid="project-row-lead">
            {lead?.length ? `lead ${lead.map((l) => l.name).join(', ')}` : 'no lead'}
          </span>
        )}
        {typeof p.data.status === 'string' && p.data.status && (
          <span className="shrink-0 rounded-sm border px-1 text-tiny text-fg-tertiary">{p.data.status}</span>
        )}
        <span className="w-8 shrink-0 text-right text-micro text-fg-quaternary">{timeAgo(p.updatedAt)}</span>
      </Link>
    )
  }

  const groupRow = (r: Extract<Row, { type: 'group' }>, i: number) => (
    <div
      key={`g:${r.node.id}`}
      role="treeitem"
      aria-level={r.level}
      aria-expanded={r.expanded}
      aria-selected={false}
      className={cn(rowClass, 'cursor-default select-none', r.level === 1 && i > 0 && 'border-t')}
      style={indent(r.level)}
      data-testid="project-group"
      data-group={r.node.id}
      {...rowProps(i)}
      tabIndex={i === at ? 0 : -1}
      onKeyDown={(e) => onRowKey(e, i)}
      onClick={() => {
        setActive(i)
        toggle(r.node, !r.expanded)
      }}
    >
      <ChevronRight
        className={cn('-ml-5 size-3.5 shrink-0 text-fg-quaternary transition-transform', r.expanded && 'rotate-90')}
      />
      <span className="text-fg-tertiary [&_svg]:size-4">{r.expanded ? <FolderOpen /> : <Folder />}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg-secondary group-hover:text-foreground">{r.node.label}</span>
      <span className="shrink-0 text-micro text-fg-tertiary tabular-nums" data-testid="project-group-count">
        {r.node.count}
      </span>
    </div>
  )

  return (
    <Page
      title={title}
      icon={<FolderKanban />}
      actions={
        <Can>
          <Button size="sm" variant="outline" onClick={() => setNewOpen(true)}>
            <Plus /> New project
          </Button>
        </Can>
      }
      filters={
        <>
          <div className="relative w-64 max-w-full">
            <Search className="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKey}
              placeholder="Search projects"
              aria-label="Search projects"
              aria-controls="project-list"
              aria-activedescendant={(searching || navigated) && rows.length ? `project-row-${at}` : undefined}
              className="h-7 pr-7 pl-7 text-mini"
            />
            {!query && <Kbd className="absolute top-1/2 right-1.5 -translate-y-1/2">/</Kbd>}
          </div>
          {!searching && tree.length > 0 && (
            <>
              <Button size="sm" variant="ghost" className="h-7 text-fg-tertiary" onClick={() => setAll(true)}>
                <ChevronsUpDown /> Expand all
              </Button>
              <Button size="sm" variant="ghost" className="h-7 text-fg-tertiary" onClick={() => setAll(false)}>
                <ChevronsDownUp /> Collapse all
              </Button>
            </>
          )}
          <span className="ml-auto text-micro text-fg-tertiary" data-testid="project-count">
            {searching ? `${rows.length} of ${projects.length}` : projects.length}
          </span>
        </>
      }
    >
      {list.error && !list.data ? (
        <ErrorState error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <LoadingRows />
      ) : rows.length === 0 ? (
        <EmptyState
          text={searching ? `No projects match “${query.trim()}”.` : 'No projects yet.'}
          action={
            !searching && (
              <Can>
                <Button size="sm" onClick={() => setNewOpen(true)}>
                  New project
                </Button>
              </Can>
            )
          }
        />
      ) : searching ? (
        <div
          ref={listRef}
          id="project-list"
          role="listbox"
          aria-label="Matching projects"
          className="py-1"
          data-testid="project-results"
        >
          {rows.map((r, i) => r.type === 'result' && projectRow(r.project, i, 1, { match: r.match, group: r.group }))}
        </div>
      ) : (
        <div
          ref={listRef}
          id="project-list"
          role="tree"
          aria-label="Projects by repository group"
          className="py-1"
          data-testid="project-tree"
        >
          {rows.map((r, i) => {
            if (r.type === 'group') return groupRow(r, i)
            if (r.type === 'project') return projectRow(r.project, i, r.level)
            return null
          })}
        </div>
      )}
      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} onCreated={(r) => navigate(`${basePath}/${r.project.id}`)} />
    </Page>
  )
}
