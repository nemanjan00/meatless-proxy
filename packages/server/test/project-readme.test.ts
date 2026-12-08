/**
 * A project's README (src/projects/readme.ts): which file is the README, where relative links and images
 * resolve on GitLab and GitHub, the 10-minute cache, and that anything going wrong is "no README".
 */
import type { Json } from '@mp/core'
import { ManualClock, silentLogger } from '@mp/core'
import type { Project } from '@mp/directory'
import { describe, expect, it } from 'vitest'
import { hostLinks, pickReadme, type ReadmeDeps, readmeFormat, readmeReader, repoWebBase } from '../src/projects/readme.ts'
import { testApp } from './helpers.ts'

const project = (repositories: Project['data']['repositories'], id = 'prj_1'): Project =>
  ({ id, data: { name: 'Payments API', repositories } }) as unknown as Project

describe('which file is the README', () => {
  it('prefers markdown, then a bare README, then other formats', () => {
    expect(pickReadme(['src', 'readme.txt', 'README.md', 'README'])).toBe('README.md')
    expect(pickReadme(['README', 'readme.rst'])).toBe('README')
    expect(pickReadme(['Readme.markdown', 'readme.txt'])).toBe('Readme.markdown')
    expect(pickReadme(['index.md', 'READMEFIRST.md', 'docs'])).toBeNull()
  })

  it('renders markdown and a bare README as markdown, anything else as text', () => {
    expect(readmeFormat('README.md')).toBe('markdown')
    expect(readmeFormat('README')).toBe('markdown')
    expect(readmeFormat('README.txt')).toBe('text')
  })
})

describe('links on the host', () => {
  it('builds the repository page from https and ssh URLs, not from local ones', () => {
    expect(repoWebBase({ url: 'git@git.example.com:acme/pay.git' })).toBe('https://git.example.com/acme/pay')
    expect(repoWebBase({ url: 'https://github.com/acme/widgets.git' })).toBe('https://github.com/acme/widgets')
    expect(repoWebBase({ url: 'git@x:acme/a.git', httpUrl: 'https://x.example.com/acme/a' })).toBe('https://x.example.com/acme/a')
    expect(repoWebBase({ url: 'local:pay' })).toBeNull()
  })

  it('resolves files against /-/blob and /-/raw on GitLab, /blob and /raw on GitHub, keeping slashes in refs', () => {
    expect(hostLinks('gitlab', 'https://git.example.com/acme/pay', 'main', 'README.md')).toEqual({
      blobBase: 'https://git.example.com/acme/pay/-/blob/main',
      rawBase: 'https://git.example.com/acme/pay/-/raw/main',
      webUrl: 'https://git.example.com/acme/pay/-/blob/main/README.md',
    })
    expect(hostLinks('github', 'https://github.com/acme/w', 'release/1 x', 'docs/READ ME.md').webUrl).toBe(
      'https://github.com/acme/w/blob/release/1%20x/docs/READ%20ME.md',
    )
  })
})

function deps(over: Partial<ReadmeDeps> = {}) {
  const clock = new ManualClock(Date.parse('2026-12-01T10:00:00Z'))
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const d: ReadmeDeps = {
    clock,
    logger: silentLogger,
    hostOf: (url) => (url.includes('github.com') ? 'github' : 'gitlab'),
    async callTool(_host, _p, tool, args): Promise<Json> {
      calls.push({ tool, args })
      if (tool === 'list_tree')
        return [
          { path: 'src', type: 'dir' },
          { path: 'README.md', type: 'file' },
        ]
      return { path: 'README.md', ref: 'main', size: 20, content: '# Payments\n\n![logo](docs/logo.png)\n' }
    },
    ...over,
  }
  return { d, clock, calls }
}

describe('reading a README', () => {
  it('reads it through the GitLab tools at the default branch, with its links', async () => {
    const { d, calls } = deps()
    const r = await readmeReader(d).read(project([{ url: 'git@git.example.com:acme/payments-api.git', defaultBranch: 'main' }]))
    expect(r).toEqual({
      path: 'README.md',
      ref: 'main',
      format: 'markdown',
      content: '# Payments\n\n![logo](docs/logo.png)\n',
      source: 'gitlab',
      blobBase: 'https://git.example.com/acme/payments-api/-/blob/main',
      rawBase: 'https://git.example.com/acme/payments-api/-/raw/main',
      webUrl: 'https://git.example.com/acme/payments-api/-/blob/main/README.md',
    })
    expect(calls.map((c) => c.tool)).toEqual(['list_tree', 'get_file'])
    expect(calls[1]!.args).toMatchObject({ project: 'acme/payments-api', path: 'README.md', ref: 'main' })
  })

  it('uses the repo argument on GitHub', async () => {
    const { d, calls } = deps()
    const r = await readmeReader(d).read(project([{ url: 'https://github.com/acme/widgets' }]))
    expect(r?.source).toBe('github')
    expect(r?.rawBase).toBe('https://github.com/acme/widgets/raw/main')
    expect(calls[0]!.args).toEqual({ repo: 'acme/widgets' })
  })

  it('caches for 10 minutes, then reads again', async () => {
    const { d, clock, calls } = deps()
    const reader = readmeReader(d)
    const p = project([{ url: 'https://git.example.com/acme/pay' }])
    await reader.read(p)
    clock.advance(9 * 60_000)
    await reader.read(p)
    expect(calls).toHaveLength(2)
    clock.advance(2 * 60_000)
    await reader.read(p)
    expect(calls).toHaveLength(4)
  })

  it('is null without a README, a repository, a host, or when the host fails', async () => {
    const none = deps({ callTool: async () => [{ path: 'src', type: 'dir' }] })
    expect(await readmeReader(none.d).read(project([{ url: 'https://git.example.com/a/b' }]))).toBeNull()
    expect(await readmeReader(deps().d).read(project([]))).toBeNull()
    expect(
      await readmeReader(deps({ hostOf: () => null }).d).read(project([{ url: 'https://elsewhere.example/a/b' }])),
    ).toBeNull()
    const down = deps({
      callTool: async () => {
        throw new Error('503')
      },
    })
    expect(await readmeReader(down.d).read(project([{ url: 'https://git.example.com/a/b' }]))).toBeNull()
    const binary = deps({
      callTool: async (_h, _p, tool) => (tool === 'list_tree' ? [{ path: 'README', type: 'file' }] : { binary: true }),
    })
    expect(await readmeReader(binary.d).read(project([{ url: 'https://git.example.com/a/b' }]))).toBeNull()
  })

  it('reads a local repository without links to a host, and cuts a huge README', async () => {
    const big = `# Big\n${'x'.repeat(300 * 1024)}`
    const { d } = deps({
      localRepos: {
        tree: async () => ({ ref: 'main', entries: [{ name: 'README.md', type: 'file' }] }),
        readFile: async (_slug, o) => ({
          path: o.path,
          ref: 'main',
          size: big.length,
          binary: false,
          tooLarge: false,
          content: big,
        }),
      },
    })
    const r = await readmeReader(d).read(project([{ url: 'local:pay' }]))
    expect(r).toMatchObject({ path: 'README.md', ref: 'main', source: 'local', truncated: true })
    expect(r?.blobBase).toBeUndefined()
    expect(new TextEncoder().encode(r!.content).length).toBeLessThanOrEqual(256 * 1024)
  })
})

describe('GET /api/projects/:id/readme', () => {
  it('serves the README of a local project to everyone signed in, and null for a project without one', async () => {
    const files: Record<string, string> = { 'README.md': '# Hello\n\nSee [the guide](docs/guide.md).\n' }
    const t = await testApp({
      overrides: {
        localRepos: {
          tree: async () => ({
            path: '',
            ref: 'main',
            entries: Object.keys(files).map((name) => ({ name, type: 'file' as const })),
          }),
          readFile: async (_slug: string, o: { path: string }) => ({
            path: o.path,
            ref: 'main',
            size: files[o.path]!.length,
            binary: false,
            tooLarge: false,
            content: files[o.path]!,
          }),
        } as never,
      },
    })
    try {
      const s = t.a.services
      const p = await s.directory.projects.create({ name: 'Pay', repositories: [{ url: 'local:pay' }] } as never)
      const bare = await s.directory.projects.create({ name: 'Bare' } as never)
      const vic = await s.directory.contacts.create({ name: 'Vic', kind: 'person' })
      const viewer = await t.as(vic.id, { access: 'viewer' })
      const r = await t.req('GET', `/api/projects/${p.id}/readme`, undefined, viewer)
      expect(r.status).toBe(200)
      expect(r.body).toEqual({
        projectId: p.id,
        readme: { path: 'README.md', ref: 'main', format: 'markdown', content: files['README.md'], source: 'local' },
      })
      expect((await t.req('GET', `/api/projects/${bare.id}/readme`)).body).toEqual({ projectId: bare.id, readme: null })
      expect((await t.req('GET', '/api/projects/prj_missing/readme')).status).toBe(404)
      expect((await t.req('GET', `/api/projects/${p.id}/readme`, undefined, { authorization: '' })).status).toBe(401)
    } finally {
      await t.close()
    }
  })
})
