/**
 * The Projects list as a tree: projects grouped by the namespace of their repository (a GitLab group and
 * subgroups: `acme/billing` for `git@host:acme/billing/api.git`). Pure functions, so they're tested on their own.
 */

/** The node for projects with no repository, or one at a host's top level. */
export const OTHER_ID = 'other'
export const OTHER_LABEL = 'Other'
/** The node for projects on a repository the harness hosts (`local:` URLs). */
export const LOCAL_ID = 'local'
export const LOCAL_LABEL = 'Local repositories'

/** What the tree needs of a project. */
export interface TreeProject {
  id: string
  data: Record<string, unknown>
}

export interface ProjectGroupNode<P extends TreeProject = TreeProject> {
  /** Stable id: the namespace path (`acme/billing`), with the host in front when several hosts are listed. */
  id: string
  /** What the row shows: one segment, or several joined when a group only holds one subgroup (`acme / billing`). */
  label: string
  groups: ProjectGroupNode<P>[]
  projects: P[]
  /** Projects in this group and every group beneath it. */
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

const repositoriesOf = (data: Record<string, unknown>): { url: string; httpUrl?: string }[] =>
  Array.isArray(data.repositories)
    ? (data.repositories as unknown[]).filter(
        (r): r is { url: string; httpUrl?: string } => !!r && typeof (r as { url?: unknown }).url === 'string',
      )
    : []

/** Where a project sits: its first repository's host and namespace segments, or `local` / `other`. */
export function projectPlace(data: Record<string, unknown>): { host?: string; segments: string[]; special?: 'local' | 'other' } {
  const first = repositoriesOf(data)[0]
  if (!first) return { segments: [], special: 'other' }
  if (first.url.startsWith('local:')) return { segments: [], special: 'local' }
  const at = repoHostAndPath(first.url) ?? (first.httpUrl ? repoHostAndPath(first.httpUrl) : null)
  if (!at) return { segments: [], special: 'other' }
  const segments = at.path.split('/').filter(Boolean).slice(0, -1)
  return segments.length ? { host: at.host, segments } : { segments: [], special: 'other' }
}

/** A project's repository path (`acme/billing/api`), for showing and searching; empty without one. */
export function projectRepoPath(data: Record<string, unknown>): string {
  const first = repositoriesOf(data)[0]
  if (!first) return ''
  if (first.url.startsWith('local:')) return first.url.slice('local:'.length)
  return (repoHostAndPath(first.url) ?? (first.httpUrl ? repoHostAndPath(first.httpUrl) : null))?.path ?? ''
}

interface Building<P extends TreeProject> {
  id: string
  segment: string
  children: Map<string, Building<P>>
  projects: P[]
}

const nameOf = (p: TreeProject) => String(p.data.name ?? p.id)
const byName = (a: TreeProject, b: TreeProject) => nameOf(a).localeCompare(nameOf(b))

function finish<P extends TreeProject>(b: Building<P>, label: string): ProjectGroupNode<P> {
  // A group with no projects of its own and one subgroup reads as one row: `acme / billing`.
  if (b.projects.length === 0 && b.children.size === 1) {
    const only = [...b.children.values()][0]!
    return finish(only, `${label} / ${only.segment}`)
  }
  const groups = [...b.children.values()].map((c) => finish(c, c.segment)).sort((x, y) => x.label.localeCompare(y.label))
  const projects = [...b.projects].sort(byName)
  return { id: b.id, label, groups, projects, count: projects.length + groups.reduce((s, g) => s + g.count, 0) }
}

/**
 * Groups projects into a tree by their first repository's namespace. Groups come in name order, then
 * "Local repositories" and "Other". When the projects span several hosts, each host is a top-level group.
 */
export function buildProjectTree<P extends TreeProject>(projects: readonly P[]): ProjectGroupNode<P>[] {
  const places = projects.map((p) => ({ p, place: projectPlace(p.data) }))
  const hosts = new Set(places.flatMap(({ place }) => (place.host ? [place.host] : [])))
  const byHost = hosts.size > 1
  const root: Building<P> = { id: '', segment: '', children: new Map(), projects: [] }
  const local: P[] = []
  const other: P[] = []
  for (const { p, place } of places) {
    if (place.special === 'local') {
      local.push(p)
      continue
    }
    if (place.special === 'other') {
      other.push(p)
      continue
    }
    const segments = byHost ? [place.host!, ...place.segments] : place.segments
    let at = root
    for (const segment of segments) {
      let next = at.children.get(segment)
      if (!next) {
        next = { id: at.id ? `${at.id}/${segment}` : segment, segment, children: new Map(), projects: [] }
        at.children.set(segment, next)
      }
      at = next
    }
    at.projects.push(p)
  }
  const groups = [...root.children.values()].map((c) => finish(c, c.segment)).sort((x, y) => x.label.localeCompare(y.label))
  const special = (id: string, label: string, list: P[]): ProjectGroupNode<P>[] =>
    list.length ? [{ id, label, groups: [], projects: [...list].sort(byName), count: list.length }] : []
  return [...groups, ...special(`:${LOCAL_ID}`, LOCAL_LABEL, local), ...special(`:${OTHER_ID}`, OTHER_LABEL, other)]
}

/** One visible row of the tree: a group (expandable) or a project. */
export type TreeRow<P extends TreeProject = TreeProject> =
  | { type: 'group'; node: ProjectGroupNode<P>; level: number; parent?: string; expanded: boolean }
  | { type: 'project'; project: P; level: number; parent?: string }

/** The rows shown, in order, given which groups are open. */
export function visibleRows<P extends TreeProject>(
  nodes: readonly ProjectGroupNode<P>[],
  isExpanded: (node: ProjectGroupNode<P>, level: number) => boolean,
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
      ...node.projects.map((project): TreeRow<P> => ({ type: 'project', project, level: level + 1, parent: node.id })),
    ]
  })
}

/** Every group id in the tree (for "expand all"). */
export function allGroupIds(nodes: readonly ProjectGroupNode[]): string[] {
  return nodes.flatMap((n) => [n.id, ...allGroupIds(n.groups)])
}

/** The group path a project sits under, for showing next to it in search results (`acme / billing`). */
export function groupLabelOf(nodes: readonly ProjectGroupNode[], projectId: string, trail: string[] = []): string | null {
  for (const n of nodes) {
    const here = [...trail, n.label]
    if (n.projects.some((p) => p.id === projectId)) return here.join(' / ')
    const below = groupLabelOf(n.groups, projectId, here)
    if (below) return below
  }
  return null
}
