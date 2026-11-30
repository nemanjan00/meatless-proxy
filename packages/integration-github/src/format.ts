/** Compact shapes for tool results: what the model needs, not raw API dumps. */

export const truncate = (s: string | null | undefined, max: number): string => {
  const t = s ?? ''
  return t.length > max ? `${t.slice(0, max)}… [truncated, ${t.length - max} more chars]` : t
}

const logins = (list: any): string[] | undefined =>
  Array.isArray(list) ? list.map((u) => u?.login).filter((u): u is string => typeof u === 'string') : undefined

const labelNames = (list: any): string[] | undefined =>
  Array.isArray(list)
    ? list.map((l) => (typeof l === 'string' ? l : l?.name)).filter((l): l is string => typeof l === 'string')
    : undefined

export function repo(r: any) {
  return {
    id: r.id,
    repo: r.full_name,
    name: r.name,
    description: r.description ? truncate(r.description, 500) : undefined,
    default_branch: r.default_branch,
    visibility: r.visibility ?? (r.private ? 'private' : 'public'),
    web_url: r.html_url,
    ssh_url: r.ssh_url,
    http_url: r.clone_url,
    archived: r.archived || undefined,
    fork: r.fork || undefined,
    pushed_at: r.pushed_at,
    permissions: r.permissions
      ? Object.entries(r.permissions)
          .filter(([, v]) => v === true)
          .map(([k]) => k)
      : undefined,
  }
}

export function branch(b: any, defaultBranch?: string) {
  return {
    name: b.name,
    default: (defaultBranch !== undefined && b.name === defaultBranch) || undefined,
    protected: b.protected || undefined,
    commit: b.commit?.sha ? String(b.commit.sha).slice(0, 8) : undefined,
  }
}

export function commit(c: any) {
  const message = String(c.commit?.message ?? c.message ?? '')
  return {
    id: String(c.sha ?? c.id ?? '').slice(0, 8),
    title: message.split('\n')[0],
    author: c.commit?.author?.name ?? c.author?.name ?? c.author?.login,
    date: c.commit?.committer?.date ?? c.commit?.author?.date ?? c.timestamp,
  }
}

export function pullRequest(p: any) {
  return {
    number: p.number,
    repo: p.base?.repo?.full_name,
    title: p.title,
    state: p.merged_at || p.merged ? 'merged' : p.state,
    draft: !!p.draft,
    author: p.user?.login,
    head_branch: p.head?.ref,
    base_branch: p.base?.ref,
    labels: labelNames(p.labels),
    assignees: logins(p.assignees),
    reviewers: logins(p.requested_reviewers),
    mergeable_state: p.mergeable_state ?? undefined,
    mergeable: p.mergeable ?? undefined,
    web_url: p.html_url,
    created_at: p.created_at,
    updated_at: p.updated_at,
  }
}

export function issue(i: any) {
  return {
    number: i.number,
    title: i.title,
    state: i.state,
    state_reason: i.state_reason ?? undefined,
    author: i.user?.login,
    assignees: logins(i.assignees),
    labels: labelNames(i.labels),
    milestone: i.milestone?.title,
    pull_request: i.pull_request ? true : undefined,
    web_url: i.html_url,
    created_at: i.created_at,
    updated_at: i.updated_at,
  }
}

export function comment(c: any) {
  return {
    id: c.id,
    author: c.user?.login,
    body: truncate(c.body, 2000),
    path: c.path ?? undefined,
    line: c.line ?? c.original_line ?? undefined,
    in_reply_to: c.in_reply_to_id ?? undefined,
    web_url: c.html_url,
    created_at: c.created_at,
  }
}

export function workflowRun(r: any) {
  if (!r) return undefined
  return {
    id: r.id,
    name: r.name ?? r.display_title,
    status: r.status,
    conclusion: r.conclusion ?? undefined,
    event: r.event,
    branch: r.head_branch,
    sha: r.head_sha ? String(r.head_sha).slice(0, 8) : undefined,
    web_url: r.html_url,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }
}

export function job(j: any) {
  const failedStep = Array.isArray(j.steps) ? j.steps.find((s: any) => s.conclusion === 'failure') : undefined
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion ?? undefined,
    failed_step: failedStep?.name,
    started_at: j.started_at ?? undefined,
    completed_at: j.completed_at ?? undefined,
    web_url: j.html_url,
  }
}

export function checkRun(c: any) {
  return {
    id: c.id,
    name: c.name,
    app: c.app?.slug,
    status: c.status,
    conclusion: c.conclusion ?? undefined,
    summary: c.output?.title ? truncate(c.output.title, 200) : undefined,
    web_url: c.html_url ?? c.details_url,
  }
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g')

/** Removes ANSI colour codes, Actions' log timestamps and group markers from a job log. */
export function cleanLog(s: string): string {
  return s
    .replace(ANSI_RE, '')
    .replace(/^﻿/, '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z ?/gm, '')
    .replace(/^##\[(group|endgroup)\]/gm, '')
    .replace(/\r(?!\n)/g, '\n')
}

/** Counts added and removed lines in a unified diff. */
export function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++
  }
  return { additions, deletions }
}

/** Drops undefined fields, so results stay compact. */
export function compact<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
