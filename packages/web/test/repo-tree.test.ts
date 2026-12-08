import { describe, expect, it } from 'vitest'
import {
  allGroupIds,
  buildRepoTree,
  fullRepoPath,
  groupPathOf,
  LOCAL_ID,
  locateRepo,
  OTHER_ID,
  projectLocation,
  projectRepoPath,
  repoHostAndPath,
  visibleRows,
} from '../src/lib/repo-tree.ts'

interface P {
  id: string
  data: { name: string; repositories?: { url: string; httpUrl?: string }[] }
}
const project = (id: string, name: string, ...urls: string[]): P => ({
  id,
  data: { name, ...(urls.length ? { repositories: urls.map((url) => ({ url })) } : {}) },
})
const build = (ps: P[]) =>
  buildRepoTree(
    ps,
    (p) => projectLocation(p.data),
    (a, b) => a.data.name.localeCompare(b.data.name),
  )
const label = (r: ReturnType<typeof visibleRows<P>>[number]) => (r.type === 'group' ? r.node.label : r.item.data.name)

describe('repository paths', () => {
  it('reads ssh, ssh:// and https URLs alike', () => {
    expect(repoHostAndPath('git@git.example.com:acme/billing/api.git')).toEqual({
      host: 'git.example.com',
      path: 'acme/billing/api',
    })
    expect(repoHostAndPath('https://git.example.com/acme/billing/api')).toEqual({
      host: 'git.example.com',
      path: 'acme/billing/api',
    })
    expect(repoHostAndPath('ssh://git@git.example.com:2222/acme/api.git')).toEqual({ host: 'git.example.com', path: 'acme/api' })
    expect(repoHostAndPath('https://git.example.com/acme/api/-/tree/main')).toEqual({ host: 'git.example.com', path: 'acme/api' })
    expect(repoHostAndPath('not a url')).toBeNull()
  })

  it('locates by the first URL that reads, local ones apart, and writes the full path Go style', () => {
    expect(locateRepo('garbage', 'https://git.example.com/acme/x.git')).toEqual({ host: 'git.example.com', path: 'acme/x' })
    expect(locateRepo(null, undefined)).toBeNull()
    expect(locateRepo('local:notes')).toBe('local')
    expect(fullRepoPath({ host: 'git.example.com', path: 'acme/x' })).toBe('git.example.com/acme/x')
    expect(fullRepoPath({ path: 'acme/x' })).toBe('acme/x')
    expect(fullRepoPath('local')).toBe('')
    expect(
      projectLocation({ repositories: [{ url: 'git@git.example.com:acme/a.git' }, { url: 'https://code.example.org/b/c' }] }),
    ).toEqual({
      host: 'git.example.com',
      path: 'acme/a',
    })
    expect(projectLocation({ repositories: [{ url: 'nope', httpUrl: 'https://git.example.com/acme/x.git' }] })).toMatchObject({
      path: 'acme/x',
    })
    expect(projectLocation({})).toBeNull()
    expect(projectRepoPath({ repositories: [{ url: 'git@git.example.com:acme/billing/api.git' }] })).toBe(
      'git.example.com/acme/billing/api',
    )
    expect(projectRepoPath({ repositories: [{ url: 'local:notes' }] })).toBe('notes')
    expect(projectRepoPath({})).toBe('')
  })
})

describe('buildRepoTree', () => {
  const projects = [
    project('p1', 'Billing API', 'git@git.example.com:acme/billing/billing-api.git'),
    project('p2', 'Dunning', 'https://git.example.com/acme/billing/dunning'),
    project('p3', 'Card Gateway', 'https://git.example.com/acme/billing/integrations/card-gateway'),
    project('p4', 'Payments API', 'https://git.example.com/acme/payments-api'),
    project('p5', 'DNS', 'git@git.example.com:acme/platform/infra/dns.git'),
    project('p6', 'Roadmap'),
    project('p7', 'Notes', 'local:notes'),
    project('p8', 'Gift Finder', 'https://code.example.org/labs/prototypes/2026/gift-finder'),
    project('p9', 'Lonely', 'https://git.example.com/lonely'),
  ]
  const tree = build(projects)

  it('roots each repository at its host, folds single-child chains, and puts Local and Other last', () => {
    expect(tree.map((n) => [n.id, n.label, n.count])).toEqual([
      ['code.example.org/labs/prototypes/2026', 'code.example.org/labs/prototypes/2026', 1],
      // The host holds only acme: one row.
      ['git.example.com/acme', 'git.example.com/acme', 5],
      [LOCAL_ID, 'Local repositories', 1],
      // No repository, or one with no group.
      [OTHER_ID, 'Other', 2],
    ])
    const acme = tree[1]!
    expect(acme.items.map((p) => p.data.name)).toEqual(['Payments API'])
    expect(acme.groups.map((g) => [g.id, g.label, g.count])).toEqual([
      ['git.example.com/acme/billing', 'billing', 3],
      ['git.example.com/acme/platform/infra', 'platform/infra', 1],
    ])
    const billing = acme.groups[0]!
    expect(billing.items.map((p) => p.data.name)).toEqual(['Billing API', 'Dunning'])
    expect(billing.groups.map((g) => g.id)).toEqual(['git.example.com/acme/billing/integrations'])
  })

  it('keeps hosts apart when a group name repeats', () => {
    const two = build([project('a', 'A', 'https://git.example.com/acme/a'), project('b', 'B', 'https://code.example.org/acme/b')])
    expect(two.map((n) => n.label)).toEqual(['code.example.org/acme', 'git.example.com/acme'])
  })

  it('groups items with no host by their path alone', () => {
    const t = buildRepoTree(['acme/web/a', 'acme/web/b', 'tools/c'], (p) => ({ path: p }))
    expect(t.map((n) => [n.label, n.count])).toEqual([
      ['acme/web', 2],
      ['tools', 1],
    ])
  })

  it('lists visible rows by what is expanded', () => {
    expect(visibleRows(tree, () => false).every((r) => r.type === 'group')).toBe(true)
    const top = visibleRows(tree, (_n, level) => level === 1)
    expect(top.slice(1, 5).map(label)).toEqual(['Gift Finder', 'git.example.com/acme', 'billing', 'platform/infra'])
    const all = visibleRows(tree, () => true)
    expect(all.filter((r) => r.type === 'item')).toHaveLength(projects.length)
    const card = all.find((r) => r.type === 'item' && r.item.id === 'p3')!
    expect(card).toMatchObject({ level: 4, parent: 'git.example.com/acme/billing/integrations' })
  })

  it('names every group and the path to an item', () => {
    expect(allGroupIds(tree)).toContain('git.example.com/acme/billing/integrations')
    expect(groupPathOf(tree, projects[2]!)).toBe('git.example.com/acme/billing/integrations')
    expect(groupPathOf(tree, projects[5]!)).toBe('Other')
    expect(groupPathOf(tree, project('x', 'X'))).toBeNull()
  })

  it('an empty list is an empty tree', () => {
    expect(build([])).toEqual([])
  })
})
