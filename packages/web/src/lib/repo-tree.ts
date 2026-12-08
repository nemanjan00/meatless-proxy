/**
 * Repositories as a tree, Go-module style: the full path with the host as the root, `git.example.com › acme ›
 * billing › api` for `git@git.example.com:acme/billing/api.git` or its https URL. Used by the Projects list and by
 * GitLab's project browser. Pure functions, so they're tested on their own.
 */

/** The node for items with no repository (or one with no group). */
export const OTHER_ID = ':other'
export const OTHER_LABEL = 'Other'
/** The node for projects on a repository the harness hosts (`local:` URLs). */
export const LOCAL_ID = ':local'
export const LOCAL_LABEL = 'Local repositories'

/** Where an item's repository is: a host (when known) and the path, `local` for a harness-hosted one, or null. */
export type RepoLocation = { host?: string; path: string } | 'local' | null

export interface RepoGroupNode<P> {
  /** Stable id: the full group path, `git.example.com/acme/billing`. */
  id: string
  /** What the row shows: one segment, or several joined with `/` when a group only holds one subgroup. */
  label: string
  groups: RepoGroupNode<P>[]
  items: P[]
  /** Items in this group and every group beneath it. */
  count: number
}

/** A repository URL's host and path: `git@host:path`, `ssh://…`, or an https URL. */
export function repoHostAndPath(url: string): { host: string; path: string } | null {
  const u = url.trim()
  const scp = /^[\w.-]+@([^:/]+):(?!\/)(.+)$/.exec(u)
  let host: string
  let path: string
  if (scp) {
    host = scp[1]!
    path = scp[2]!
  } else {
    try {
      const parsed = new URL(u)
      if (!parsed.hostname) return null
      host = parsed.hostname
      path = parsed.pathname
    } catch {
      return null
    }
  }
  const clean = path
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    // GitLab web URLs: `group/repo/-/tree/main` is still `group/repo`.
    .replace(/\/-\/.*$/, '')
  return clean ? { host: host.toLowerCase(), path: clean } : null
}

/** The first of these URLs that reads as a repository location; a `local:` URL is `local`. */
export function locateRepo(...urls: (string | null | undefined)[]): RepoLocation {
  for (const url of urls) {
    if (!url) continue
    if (url.startsWith('local:')) return 'local'
    const at = repoHostAndPath(url)
    if (at) return at
  }
  return null
}

/** `host/path`, Go import-path style (`git.example.com/acme/billing/api`); just the path when the host is unknown. */
export const fullRepoPath = (at: RepoLocation): string =>
  !at || at === 'local' ? '' : at.host ? `${at.host}/${at.path}` : at.path

const repositoriesOf = (data: Record<string, unknown>): { url: string; httpUrl?: string }[] =>
  Array.isArray(data.repositories)
    ? (data.repositories as unknown[]).filter(
        (r): r is { url: string; httpUrl?: string } => !!r && typeof (r as { url?: unknown }).url === 'string',
      )
    : []

/** Where a project's first repository is (the https URL when its `url` doesn't read). */
export function projectLocation(data: Record<string, unknown>): RepoLocation {
  const first = repositoriesOf(data)[0]
  return first ? locateRepo(first.url, first.httpUrl) : null
}

/** A project's repository path with its host (`git.example.com/acme/billing/api`), for showing and searching. */
export function projectRepoPath(data: Record<string, unknown>): string {
  const first = repositoriesOf(data)[0]
  if (first?.url.startsWith('local:')) return first.url.slice('local:'.length)
  return fullRepoPath(projectLocation(data))
}

interface Building<P> {
  id: string
  segment: string
  children: Map<string, Building<P>>
  items: P[]
}

function finish<P>(b: Building<P>, label: string, order: (a: P, b: P) => number): RepoGroupNode<P> {
  // A group with nothing of its own and one subgroup reads as one row: `git.example.com/acme`.
  if (b.items.length === 0 && b.children.size === 1) {
    const only = [...b.children.values()][0]!
    return finish(only, `${label}/${only.segment}`, order)
  }
  const groups = [...b.children.values()].map((c) => finish(c, c.segment, order)).sort((x, y) => x.label.localeCompare(y.label))
  const items = [...b.items].sort(order)
  return { id: b.id, label, groups, items, count: items.length + groups.reduce((s, g) => s + g.count, 0) }
}

/**
 * Groups items into a tree by where their repository is: the host, then each group of the path (the last segment
 * is the repository itself, so the item sits in its parent group). Groups come in name order, then "Local
 * repositories" and "Other" (no repository, or one with no group).
 */
export function buildRepoTree<P>(
  items: readonly P[],
  locate: (item: P) => RepoLocation,
  order: (a: P, b: P) => number = () => 0,
): RepoGroupNode<P>[] {
  const root: Building<P> = { id: '', segment: '', children: new Map(), items: [] }
  const local: P[] = []
  const other: P[] = []
  for (const item of items) {
    const at = locate(item)
    if (at === 'local') {
      local.push(item)
      continue
    }
    const groups = at ? at.path.split('/').filter(Boolean).slice(0, -1) : []
    if (!at || !groups.length) {
      other.push(item)
      continue
    }
    let node = root
    for (const segment of at.host ? [at.host, ...groups] : groups) {
      let next = node.children.get(segment)
      if (!next) {
        next = { id: node.id ? `${node.id}/${segment}` : segment, segment, children: new Map(), items: [] }
        node.children.set(segment, next)
      }
      node = next
    }
    node.items.push(item)
  }
  const groups = [...root.children.values()]
    .map((c) => finish(c, c.segment, order))
    .sort((x, y) => x.label.localeCompare(y.label))
  const special = (id: string, label: string, list: P[]): RepoGroupNode<P>[] =>
    list.length ? [{ id, label, groups: [], items: [...list].sort(order), count: list.length }] : []
  return [...groups, ...special(LOCAL_ID, LOCAL_LABEL, local), ...special(OTHER_ID, OTHER_LABEL, other)]
}

/** One visible row of the tree: a group (expandable) or an item. */
export type TreeRow<P> =
  | { type: 'group'; node: RepoGroupNode<P>; level: number; parent?: string; expanded: boolean }
  | { type: 'item'; item: P; level: number; parent?: string }

/** The rows shown, in order, given which groups are open. */
export function visibleRows<P>(
  nodes: readonly RepoGroupNode<P>[],
  isExpanded: (node: RepoGroupNode<P>, level: number) => boolean,
  level = 1,
  parent?: string,
): TreeRow<P>[] {
  return nodes.flatMap((node) => {
    const expanded = isExpanded(node, level)
    const self: TreeRow<P> = { type: 'group', node, level, parent, expanded }
    if (!expanded) return [self]
    return [
      self,
      ...visibleRows(node.groups, isExpanded, level + 1, node.id),
      ...node.items.map((item): TreeRow<P> => ({ type: 'item', item, level: level + 1, parent: node.id })),
    ]
  })
}

/** Every group id in the tree (for "expand all"). */
export function allGroupIds<P>(nodes: readonly RepoGroupNode<P>[]): string[] {
  return nodes.flatMap((n) => [n.id, ...allGroupIds(n.groups)])
}

/** The group path an item sits under, joined Go style (`git.example.com/acme/billing`), for search results. */
export function groupPathOf<P>(nodes: readonly RepoGroupNode<P>[], item: P, trail: string[] = []): string | null {
  for (const n of nodes) {
    const here = [...trail, n.label]
    if (n.items.includes(item)) return here.join('/')
    const below = groupPathOf(n.groups, item, here)
    if (below) return below
  }
  return null
}
