import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, Search } from 'lucide-react'
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { type FuzzyField, type FuzzyFieldsMatch, fuzzyMatchFields, highlightRuns } from '@/lib/fuzzy.ts'
import {
  allGroupIds,
  buildRepoTree,
  groupPathOf,
  type RepoGroupNode,
  type RepoLocation,
  type TreeRow,
  visibleRows,
} from '@/lib/repo-tree.ts'
import { isTypingTarget } from '@/lib/shortcuts.ts'
import { cn } from '@/lib/utils.ts'

/** Up to this many items every group starts open; past it, the first two levels (the host and its groups). */
export const OPEN_ALL_UP_TO = 40

/**
 * A list of repositories (harness projects, GitLab projects) as a Go-module-style tree by host and group, with
 * fuzzy search: `/` focuses the search, Esc clears it, ↑/↓ and Enter open; in the tree, arrows move and open or
 * close groups. Each viewer's open groups are kept in this browser under `storageKey`.
 */
export interface RepoTreeOptions<P> {
  items: readonly P[]
  /** A stable key per item. */
  keyOf(item: P): string
  /** Where the item's repository is. */
  locate(item: P): RepoLocation
  /** What search matches, the title first (it ranks highest unless weighted otherwise). */
  fields(item: P): FuzzyField[]
  /** Enter on an item (or a click, if the row doesn't handle it). */
  onOpen(item: P): void
  /** Where open and closed groups are kept (`localStorage`). */
  storageKey: string
  /** Whether a group nobody opened or closed starts open; default: all when few, else the first two levels. */
  defaultOpen?(level: number, total: number): boolean
  /** The search text, when the caller owns it (e.g. also sends it to a server). */
  query?: string
  onQueryChange?(q: string): void
  /** Whether `/` anywhere on the page focuses the search (one tree per page should take it). */
  slashToFocus?: boolean
}

type Row<P> = TreeRow<P> | { type: 'result'; item: P; match: FuzzyFieldsMatch; group: string }

/** What an item row gets: its place in the tree, the match while searching, and the props for its root element. */
export interface RepoTreeItemContext {
  level: number
  searching: boolean
  match?: FuzzyFieldsMatch
  /** The group path, while searching. */
  group?: string
  /** Spread on the row's root element: role, focus, keys, indent. */
  rowProps: {
    role: 'treeitem' | 'option'
    id: string
    tabIndex: number
    'aria-level'?: number
    'aria-selected': boolean
    'data-row': number
    'data-active'?: 'true'
    style: CSSProperties
    onKeyDown(e: KeyboardEvent<HTMLElement>): void
    onFocus(): void
  }
  /** The base row classes (height, hover, active). */
  rowClass: string
}

function readExpanded(key: string): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

let nextTreeId = 0

/** The tree's state and keyboard handling; `RepoTreeSearch` and `RepoTreeList` render it. */
export function useRepoTree<P>(o: RepoTreeOptions<P>) {
  const [ownQuery, setOwnQuery] = useState('')
  const query = o.query ?? ownQuery
  const setQuery = o.onQueryChange ?? setOwnQuery
  const [active, setActive] = useState(0)
  // Arrow keys were used: show the active row (search results always show it, so Enter has a target).
  const [navigated, setNavigated] = useState(false)
  const [expanded, setExpandedState] = useState<Record<string, boolean>>(() => readExpanded(o.storageKey))
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [treeId] = useState(() => `repo-tree-${++nextTreeId}`)
  const { items, locate, fields, keyOf, onOpen, defaultOpen } = o

  const setExpanded = (next: Record<string, boolean>) => {
    setExpandedState(next)
    try {
      localStorage.setItem(o.storageKey, JSON.stringify(next))
    } catch {
      // Storage blocked or full: the tree still works for this visit.
    }
  }

  const title = useCallback((p: P) => fields(p)[0]?.text ?? '', [fields])
  const tree = useMemo(() => buildRepoTree(items, locate, (a, b) => title(a).localeCompare(title(b))), [items, locate, title])
  const searching = query.trim().length > 0
  const isOpen = useCallback(
    (node: RepoGroupNode<P>, level: number) =>
      expanded[node.id] ?? (defaultOpen ? defaultOpen(level, items.length) : items.length <= OPEN_ALL_UP_TO || level <= 2),
    [expanded, items.length, defaultOpen],
  )
  const rows: Row<P>[] = useMemo(() => {
    if (!searching) return visibleRows(tree, isOpen)
    return items
      .flatMap((item) => {
        const match = fuzzyMatchFields(query, fields(item))
        return match ? [{ type: 'result' as const, item, match, group: groupPathOf(tree, item) ?? '' }] : []
      })
      .sort((a, b) => b.match.score - a.match.score || title(a.item).localeCompare(title(b.item)))
  }, [searching, tree, isOpen, items, query, fields, title])
  const at = Math.min(active, Math.max(rows.length - 1, 0))

  // A new search starts at the best match.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on every query change
  useEffect(() => setActive(0), [query])

  useEffect(() => {
    if (!o.slashToFocus) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [o.slashToFocus])

  const toggle = (node: RepoGroupNode<P>, open: boolean) => setExpanded({ ...expanded, [node.id]: open })
  const setAll = (open: boolean) => setExpanded(Object.fromEntries(allGroupIds(tree).map((id) => [id, open])))
  const rowEl = (i: number) => listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`)
  const focusRow = (i: number) => {
    setActive(i)
    setNavigated(true)
    rowEl(i)?.focus()
  }
  const move = (i: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, i))
    setActive(next)
    setNavigated(true)
    rowEl(next)?.scrollIntoView?.({ block: 'nearest' })
  }
  const open = (r: Row<P> | undefined) => {
    if (!r) return
    if (r.type === 'group') toggle(r.node, !r.expanded)
    else onOpen(r.item)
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
    // Keys typed in a control inside the row (a checkbox, a button) are the control's.
    if (e.target !== e.currentTarget) return
    const r = rows[i]!
    const parent = 'parent' in r ? rows.findIndex((x) => x.type === 'group' && x.node.id === r.parent) : -1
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
        else if (parent >= 0) focusRow(parent)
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

  const rowProps = (i: number, level: number): RepoTreeItemContext['rowProps'] => ({
    role: searching ? 'option' : 'treeitem',
    id: `${treeId}-row-${i}`,
    tabIndex: i === at ? 0 : -1,
    ...(searching ? {} : { 'aria-level': level }),
    'aria-selected': searching && i === at,
    'data-row': i,
    ...((searching || navigated) && i === at ? { 'data-active': 'true' as const } : {}),
    style: { paddingLeft: `${16 + (level - 1) * 16}px` },
    onKeyDown: (e) => onRowKey(e, i),
    onFocus: () => setActive(i),
  })

  return {
    query,
    setQuery,
    searching,
    tree,
    rows,
    at,
    navigated,
    treeId,
    searchRef,
    listRef,
    keyOf,
    toggle,
    setAll,
    setActive,
    onSearchKey,
    rowProps,
  }
}

export type RepoTreeState<P> = ReturnType<typeof useRepoTree<P>>

export const ROW_CLASS =
  'group flex min-h-9 items-center gap-3 pr-4 outline-none hover:bg-secondary focus-visible:bg-secondary data-[active=true]:bg-secondary'

/** A text with its fuzzy-matched characters highlighted (brand colour). */
export function Highlighted({ text, positions }: { text: string; positions?: readonly number[] }) {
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

/** The search box (with its `/` hint). */
export function RepoTreeSearch<P>({
  state,
  label,
  placeholder,
  className,
  inputRef,
}: {
  state: RepoTreeState<P>
  label: string
  placeholder?: string
  className?: string
  inputRef?: RefObject<HTMLInputElement | null>
}) {
  const { searching, navigated, rows, at, treeId } = state
  return (
    <div className={cn('relative w-64 max-w-full', className)}>
      <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
      <Input
        ref={(el) => {
          state.searchRef.current = el
          if (inputRef) inputRef.current = el
        }}
        type="search"
        value={state.query}
        onChange={(e) => state.setQuery(e.target.value)}
        onKeyDown={state.onSearchKey}
        placeholder={placeholder ?? label}
        aria-label={label}
        aria-controls={treeId}
        aria-activedescendant={(searching || navigated) && rows.length ? `${treeId}-row-${at}` : undefined}
        className="h-7 pr-7 pl-7 text-mini"
      />
      {!state.query && <Kbd className="absolute top-1/2 right-1.5 -translate-y-1/2">/</Kbd>}
    </div>
  )
}

/** Expand all and collapse all, shown while not searching. */
export function RepoTreeControls<P>({ state }: { state: RepoTreeState<P> }) {
  if (state.searching || !state.tree.length) return null
  return (
    <>
      <Button size="sm" variant="ghost" className="h-7 text-fg-tertiary" onClick={() => state.setAll(true)}>
        <ChevronsUpDown /> Expand all
      </Button>
      <Button size="sm" variant="ghost" className="h-7 text-fg-tertiary" onClick={() => state.setAll(false)}>
        <ChevronsDownUp /> Collapse all
      </Button>
    </>
  )
}

/** The tree (or, while searching, the ranked matches). `renderItem` draws an item's row, spreading `rowProps`. */
export function RepoTreeList<P>({
  state,
  label,
  renderItem,
  testId,
  className,
  empty,
}: {
  state: RepoTreeState<P>
  label: string
  renderItem(item: P, ctx: RepoTreeItemContext): ReactNode
  testId?: string
  className?: string
  /** Shown when nothing matches the search. */
  empty?: ReactNode
}) {
  const { rows, searching, treeId, listRef } = state
  if (searching && !rows.length) return <>{empty}</>
  const body = rows.map((r, i) => {
    if (r.type === 'group') return <GroupRow key={`g:${r.node.id}`} state={state} row={r} index={i} />
    const level = r.type === 'item' ? r.level : 1
    const ctx: RepoTreeItemContext = {
      level,
      searching,
      ...(r.type === 'result' ? { match: r.match, group: r.group } : {}),
      rowProps: state.rowProps(i, level),
      rowClass: ROW_CLASS,
    }
    return <RowKey key={`i:${state.keyOf(r.item)}`}>{renderItem(r.item, ctx)}</RowKey>
  })
  return searching ? (
    <div
      ref={listRef}
      id={treeId}
      role="listbox"
      aria-label={`${label}: matches`}
      className={className}
      data-testid={testId && `${testId}-results`}
    >
      {body}
    </div>
  ) : (
    <div ref={listRef} id={treeId} role="tree" aria-label={label} className={className} data-testid={testId && `${testId}-tree`}>
      {body}
    </div>
  )
}

/** Keys the rendered item without adding a DOM element. */
const RowKey = ({ children }: { children: ReactNode }) => <>{children}</>

function GroupRow<P>({
  state,
  row,
  index,
}: {
  state: RepoTreeState<P>
  row: Extract<TreeRow<P>, { type: 'group' }>
  index: number
}) {
  const props = state.rowProps(index, row.level)
  return (
    <div
      {...props}
      role="treeitem"
      aria-expanded={row.expanded}
      tabIndex={props.tabIndex}
      onKeyDown={props.onKeyDown}
      className={cn(ROW_CLASS, 'h-9 cursor-default select-none', row.level === 1 && index > 0 && 'border-t')}
      data-testid="repo-group"
      data-group={row.node.id}
      onClick={() => {
        state.setActive(index)
        state.toggle(row.node, !row.expanded)
      }}
    >
      <ChevronRight
        className={cn('size-3.5 shrink-0 text-fg-quaternary transition-transform duration-100', row.expanded && 'rotate-90')}
      />
      <span className="-ml-1.5 text-fg-tertiary [&_svg]:size-4">{row.expanded ? <FolderOpen /> : <Folder />}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg-secondary group-hover:text-foreground">{row.node.label}</span>
      <span className="shrink-0 text-micro text-fg-tertiary tabular-nums" data-testid="repo-group-count">
        {row.node.count}
      </span>
    </div>
  )
}
