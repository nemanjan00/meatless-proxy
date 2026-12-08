import { describe, expect, it } from 'vitest'
import {
  allGroupIds,
  buildProjectTree,
  groupLabelOf,
  projectPlace,
  projectRepoPath,
  repoHostAndPath,
  visibleRows,
} from '../src/lib/project-tree.ts'

const project = (id: string, name: string, ...urls: string[]) => ({
  id,
  data: { name, ...(urls.length ? { repositories: urls.map((url) => ({ url })) } : {}) },
})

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

  it('places a project by its first repository, local and missing ones apart', () => {
    expect(
      projectPlace({ repositories: [{ url: 'git@git.example.com:acme/billing/api.git' }, { url: 'https://x.example.com/b/c' }] }),
    ).toEqual({
      host: 'git.example.com',
      segments: ['acme', 'billing'],
    })
    expect(projectPlace({})).toMatchObject({ special: 'other' })
    expect(projectPlace({ repositories: [] })).toMatchObject({ special: 'other' })
    expect(projectPlace({ repositories: [{ url: 'https://git.example.com/lonely' }] })).toMatchObject({ special: 'other' })
    expect(projectPlace({ repositories: [{ url: 'local:notes' }] })).toMatchObject({ special: 'local' })
    expect(projectPlace({ repositories: [{ url: 'garbage', httpUrl: 'https://git.example.com/acme/x.git' }] })).toMatchObject({
      segments: ['acme'],
    })
    expect(projectRepoPath({ repositories: [{ url: 'git@git.example.com:acme/billing/api.git' }] })).toBe('acme/billing/api')
    expect(projectRepoPath({})).toBe('')
  })
})

describe('buildProjectTree', () => {
  const projects = [
    project('p1', 'Billing API', 'git@git.example.com:acme/billing/billing-api.git'),
    project('p2', 'Dunning', 'https://git.example.com/acme/billing/dunning'),
    project('p3', 'Card gateway', 'https://git.example.com/acme/billing/integrations/card-gateway'),
    project('p4', 'Payments API', 'https://git.example.com/acme/payments-api'),
    project('p5', 'DNS', 'git@git.example.com:acme/platform/infra/dns.git'),
    project('p6', 'Roadmap'),
    project('p7', 'Notes', 'local:notes'),
    project('p8', 'Gift finder', 'https://git.example.com/labs/prototypes/2026/gift-finder'),
  ]
  const tree = buildProjectTree(projects)

  it('nests groups, counts the projects beneath each, and puts Local and Other last', () => {
    expect(tree.map((n) => [n.label, n.count])).toEqual([
      ['acme', 5],
      ['labs / prototypes / 2026', 1],
      ['Local repositories', 1],
      ['Other', 1],
    ])
    const acme = tree[0]!
    expect(acme.projects.map((p) => p.data.name)).toEqual(['Payments API'])
    expect(acme.groups.map((g) => [g.id, g.label, g.count])).toEqual([
      ['acme/billing', 'billing', 3],
      // platform holds only infra: one row.
      ['acme/platform/infra', 'platform / infra', 1],
    ])
    const billing = acme.groups[0]!
    expect(billing.projects.map((p) => p.data.name)).toEqual(['Billing API', 'Dunning'])
    expect(billing.groups.map((g) => g.id)).toEqual(['acme/billing/integrations'])
  })

  it('puts the host on top when projects span several hosts', () => {
    const two = buildProjectTree([...projects.slice(0, 2), project('x', 'Mirror', 'https://code.example.org/acme/mirror')])
    expect(two.map((n) => n.label)).toEqual(['code.example.org / acme', 'git.example.com / acme / billing'])
  })

  it('lists visible rows by what is expanded', () => {
    const closed = visibleRows(tree, () => false)
    expect(closed.map((r) => r.type)).toEqual(['group', 'group', 'group', 'group'])
    const topOnly = visibleRows(tree, (_n, level) => level === 1)
    expect(topOnly.slice(0, 4).map((r) => (r.type === 'group' ? r.node.label : r.project.data.name))).toEqual([
      'acme',
      'billing',
      'platform / infra',
      'Payments API',
    ])
    const all = visibleRows(tree, () => true)
    expect(all.filter((r) => r.type === 'project')).toHaveLength(projects.length)
    const card = all.find((r) => r.type === 'project' && r.project.id === 'p3')!
    expect(card).toMatchObject({ level: 4, parent: 'acme/billing/integrations' })
  })

  it('names every group and the path to a project', () => {
    expect(allGroupIds(tree)).toContain('acme/billing/integrations')
    expect(groupLabelOf(tree, 'p3')).toBe('acme / billing / integrations')
    expect(groupLabelOf(tree, 'p6')).toBe('Other')
    expect(groupLabelOf(tree, 'nope')).toBeNull()
  })

  it('an empty list is an empty tree', () => {
    expect(buildProjectTree([])).toEqual([])
  })
})
