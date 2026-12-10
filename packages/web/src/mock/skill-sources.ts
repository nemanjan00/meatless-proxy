import {
  type Access,
  type ApiRecord,
  ApiRequestError,
  type CatalogItem,
  type CatalogSkill,
  type KnowledgeApi,
  type ProjectData,
  type SkillChange,
  type SkillChannel,
  type SkillDetail,
  type SkillRecordData,
  type SkillSourceInfo,
  type SkillUpstream,
} from '@mp/api'
import { type MockDb, mockId } from './data.ts'

/** Made-up public skills, as a source would offer them. */
interface MockPublicSkill {
  path: string
  name: string
  description: string
  whenToUse?: string
  body: string
  files: { path: string; content: string }[]
  skipped?: { path: string; reason: string }[]
  treeSha: string
}

const COMMIT = 'a3f9c2d17e6b48f0b5c1d2e3f4a5b6c7d8e9f001'
const OLD_COMMIT = '0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d5'

const SOURCES: Record<string, MockPublicSkill[]> = {
  'anthropics/skills': [
    {
      path: 'skills/release-notes',
      name: 'release-notes',
      description: 'Write release notes from merged changes, grouped for the people who read them.',
      whenToUse: 'When a release is cut and its notes are due.',
      body: '# Release notes\n\n1. List what merged since the last tag.\n2. Group it: highlights, fixes, internal.\n3. Write each line for a user, not a developer.\n\n## Check\n\n- Every highlight says what changes for the reader.',
      files: [{ path: 'template.md', content: '## Highlights\n\n## Fixes\n\n## Internal\n' }],
      treeSha: 'b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0',
    },
    {
      path: 'skills/incident-review',
      name: 'incident-review',
      description: 'Run a blameless incident review: timeline, causes, follow-ups with owners.',
      whenToUse: 'After an outage or a customer-facing incident.',
      body: '# Incident review\n\n1. Build the timeline from logs and chat.\n2. Ask why five times, about systems, not people.\n3. File follow-ups with an owner and a date.\n\n## Pitfalls\n\n- Naming a person as the cause.',
      files: [
        { path: 'timeline.md', content: '| Time | What happened | Source |\n|---|---|---|\n' },
        { path: 'scripts/collect-logs.sh', content: '#!/bin/sh\n# Collects logs around a time window.\n' },
      ],
      skipped: [{ path: 'diagram.png', reason: 'not a text file' }],
      treeSha: 'c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1',
    },
    {
      path: 'skills/spreadsheet-cleanup',
      name: 'spreadsheet-cleanup',
      description: 'Clean messy CSV exports: headers, dates, duplicates and totals.',
      body: '# Spreadsheet cleanup\n\n1. Fix the header row.\n2. Normalise dates to ISO.\n3. Drop exact duplicates and say how many.\n4. Check totals against the source.',
      files: [],
      treeSha: 'd3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2',
    },
    {
      path: 'skills/brand-voice',
      name: 'brand-voice',
      description: 'Write in a consistent company voice: short sentences, plain words, no hype.',
      body: '# Brand voice\n\n- Short sentences.\n- Plain words.\n- Say what it does, not how great it is.',
      files: [{ path: 'examples.md', content: 'Before: Revolutionary synergy.\nAfter: It saves you a step.\n' }],
      treeSha: 'e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3',
    },
  ],
  'example-org/agent-skills': [
    {
      path: 'lunch-order',
      name: 'lunch-order',
      description: 'Collect lunch orders in a thread and send one list to the place.',
      body: '# Lunch order\n\n1. Post "lunch anyone?" with the menu link.\n2. Collect orders until the cut-off.\n3. Send one list, with totals.',
      files: [],
      treeSha: 'f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4',
    },
  ],
}

/** The older version of incident-review the mock has installed, so an update shows. */
const OLD_INCIDENT = {
  description: 'Run a blameless incident review: timeline, causes, follow-ups.',
  body: '# Incident review\n\n1. Build the timeline.\n2. Ask why five times.\n3. File follow-ups.',
  files: [{ path: 'timeline.md', content: '| Time | What happened |\n|---|---|\n' }],
  treeSha: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432',
}

const hash = (d: Pick<SkillRecordData, 'description' | 'whenToUse' | 'body' | 'files'>) => {
  const s = JSON.stringify([d.description, d.whenToUse ?? '', d.body, (d.files ?? []).map((f) => [f.path, f.content])])
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(16)
}

const find = (repo: string, path: string) => SOURCES[repo]?.find((k) => k.path === path)
const url = (repo: string, path: string) => `https://github.com/${repo}/tree/main/${path}`

/** How an installed mock skill compares with the mock catalog. */
export function mockUpstream(k: ApiRecord<SkillRecordData>): SkillUpstream | null {
  const src = k.data.source
  if (!src) return null
  const latest = find(src.repo, src.path)
  const modifiedLocally = hash(k.data) !== src.contentHash
  if (!latest) return { updateAvailable: false, ignored: false, modifiedLocally, missing: true }
  const changed = latest.treeSha !== src.treeSha
  const ignored = changed && src.ignoredTreeSha === latest.treeSha
  return {
    latest: { commitSha: COMMIT, treeSha: latest.treeSha, checkedAt: new Date().toISOString() },
    updateAvailable: changed && !ignored,
    ignored,
    modifiedLocally,
    missing: false,
  }
}

function diffLines(a: string, b: string): SkillChange['lines'] {
  const x = a ? a.split('\n') : []
  const y = b ? b.split('\n') : []
  const out: SkillChange['lines'] = []
  const ys = new Set(y)
  const xs = new Set(x)
  for (const l of x) out.push(ys.has(l) ? { op: ' ', text: l } : { op: '-', text: l })
  for (const l of y) if (!xs.has(l)) out.push({ op: '+', text: l })
  return out
}

export interface MockSkillSourcesHelpers {
  db: MockDb
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  all<T>(kind: string): ApiRecord<T>[]
  write<T extends Record<string, unknown>>(kind: string, id: string, data: T): ApiRecord<T>
  access(): Access
  skillDetail(k: ApiRecord<SkillRecordData>): SkillDetail
  nameTaken(name: string, scope: SkillRecordData['scope']): boolean
  /** A channel skill's place, with its name when known. */
  channelOf(place: string | undefined): SkillChannel | null
}

type Methods = Pick<
  KnowledgeApi,
  | 'skillUpstream'
  | 'updateSkillFromSource'
  | 'ignoreSkillUpdate'
  | 'skillSources'
  | 'setSkillSources'
  | 'skillCatalog'
  | 'refreshSkillCatalog'
  | 'inspectSkillSource'
  | 'previewCatalogSkill'
  | 'installCatalogSkill'
>

/** Public skill sources in the mock, like packages/server/src/knowledge/skill-sources.ts, over a made-up catalog. */
export function createMockSkillSourcesApi(h: MockSkillSourcesHelpers): Methods {
  const { db, delay, get, all, write } = h
  const fail = (status: number, code: 'not_found' | 'validation' | 'denied' | 'conflict' | 'bad_request', message: string) =>
    Promise.reject(new ApiRequestError(status, code, message))
  const defaults = ['anthropics/skills']
  let sources = [...defaults, 'example-org/agent-skills']
  const iso = () => new Date(db.now()).toISOString()

  const entry = (repo: string, k: MockPublicSkill): CatalogSkill => ({
    id: `${repo}@main/${k.path}`,
    source: repo,
    repo,
    ref: 'main',
    commitSha: COMMIT,
    path: k.path,
    treeSha: k.treeSha,
    name: k.name,
    description: k.description,
    ...(k.whenToUse ? { whenToUse: k.whenToUse } : {}),
    files: k.files.map((f) => ({ path: f.path, size: f.content.length })),
    skipped: k.skipped ?? [],
    url: url(repo, k.path),
  })
  const item = (c: CatalogSkill): CatalogItem => ({
    ...c,
    installed: all<SkillRecordData>('skill')
      .filter((s) => s.data.source?.repo === c.repo && s.data.source.path === c.path)
      .map((s) => {
        const pid = s.data.scope.projectId
        const channel = s.data.scope.type === 'channel' ? h.channelOf(s.data.scope.place) : null
        return {
          skillId: s.id,
          name: s.data.name,
          project: pid ? { id: pid, name: get<ProjectData>('project', pid)?.data.name ?? pid } : null,
          ...(channel ? { channel } : {}),
          updateAvailable: mockUpstream(s)?.updateAvailable ?? false,
        }
      }),
  })
  const parse = (ref: string) => {
    const m = /^(?:https?:\/\/github\.com\/)?([^/@\s]+\/[^/@\s]+)(?:@[^/\s]+|\/tree\/[^/\s]+)?(?:\/(.*))?$/.exec(ref.trim())
    if (!m) return null
    return { repo: m[1]!, path: (m[2] ?? '').replace(/\/?SKILL\.md$/, '').replace(/\/$/, '') }
  }
  const admin = () => h.access() === 'admin'
  const catalog = () => ({
    sources: sources.map((s) => ({
      source: s,
      repo: s,
      count: SOURCES[s]?.length ?? 0,
      fetchedAt: iso(),
      ...(SOURCES[s] ? { commitSha: COMMIT } : { error: `repository ${s} not found` }),
    })),
    skills: sources.flatMap((s) => (SOURCES[s] ?? []).map((k) => item(entry(s, k)))),
  })

  // An installed, older incident-review: Browse and its page show the update.
  if (!all<SkillRecordData>('skill').some((s) => s.data.source)) {
    const source: SkillSourceInfo = {
      repo: 'anthropics/skills',
      path: 'skills/incident-review',
      ref: 'main',
      commitSha: OLD_COMMIT,
      treeSha: OLD_INCIDENT.treeSha,
      url: url('anthropics/skills', 'skills/incident-review'),
      installedAt: new Date(db.now() - 12 * 86_400_000).toISOString(),
      contentHash: hash({ ...OLD_INCIDENT }),
    }
    write<SkillRecordData>('skill', mockId('skl', 900), {
      name: 'incident-review',
      description: OLD_INCIDENT.description,
      body: OLD_INCIDENT.body,
      files: OLD_INCIDENT.files,
      scope: { type: 'company' },
      source,
    })
  }

  const installed = (id: string) => {
    const k = get<SkillRecordData>('skill', id)
    return k?.data.source ? k : null
  }

  return {
    skillSources: () => delay({ sources: [...sources], defaults, token: false }),
    setSkillSources: (list) => {
      if (!admin()) return fail(403, 'denied', 'admins only')
      if (list.some((s) => !parse(s))) return fail(400, 'bad_request', 'a source is owner/repo[@ref][/path]')
      sources = [...new Set(list.map((s) => parse(s)!.repo))]
      return delay({ sources: [...sources], defaults, token: false })
    },
    skillCatalog: (q = {}) => {
      const c = catalog()
      const words = (q.text ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      return delay({
        ...c,
        skills: c.skills
          .filter((k) => !q.source || k.source === q.source)
          .filter((k) => words.every((w) => `${k.name} ${k.description}`.toLowerCase().includes(w))),
      })
    },
    refreshSkillCatalog: () => (admin() ? delay(catalog()) : fail(403, 'denied', 'admins only')),
    inspectSkillSource: (ref) => {
      const r = parse(ref)
      if (!r) return fail(400, 'bad_request', 'a source is owner/repo, owner/repo@ref/path or a github.com URL')
      const list = SOURCES[r.repo]
      if (!list) return fail(400, 'validation', `couldn't read ${r.repo}: repository ${r.repo} not found`)
      return delay(
        list.filter((k) => !r.path || k.path === r.path || k.path.startsWith(`${r.path}/`)).map((k) => item(entry(r.repo, k))),
      )
    },
    previewCatalogSkill: (ref) => {
      const r = parse(ref)
      const k = r && find(r.repo, r.path)
      if (!r || !k) return fail(404, 'not_found', `a SKILL.md in ${ref} not found`)
      return delay({ ...item(entry(r.repo, k)), body: k.body, content: k.files })
    },
    installCatalogSkill: (body) => {
      if (!admin()) return fail(403, 'denied', 'admins only')
      const scope0 = body.scope ?? { type: 'company' as const }
      const always = body.alwaysApply
      if ((always === true || (typeof always === 'string' && always)) && scope0.type !== 'channel')
        return fail(400, 'bad_request', 'only a channel skill can apply always')
      if (body.pack) {
        // Every skill under the folder, each a skill of one pack (the mock keeps no pack files).
        const r = parse(body.ref)
        const list = r ? (SOURCES[r.repo] ?? []).filter((k) => !r.path || k.path.startsWith(`${r.path}/`)) : []
        if (!r || list.length === 0) return fail(404, 'not_found', `no skill under ${body.ref}`)
        if (typeof always === 'string' && !list.some((k) => k.name === always))
          return fail(400, 'bad_request', `the pack has no skill ${always}`)
        const clash = list.filter((k) => h.nameTaken(k.name, scope0)).map((k) => k.name)
        if (clash.length) return fail(409, 'conflict', `skills named ${clash.join(', ')} already exist in this scope`)
        const packId = mockId('skp', 900 + all('skill').length)
        const made = list.map((k, i) => {
          const data = {
            description: k.description,
            ...(k.whenToUse ? { whenToUse: k.whenToUse } : {}),
            body: k.body,
            files: k.files,
          }
          return write<SkillRecordData>('skill', mockId('skl', 950 + all('skill').length + i), {
            name: k.name,
            ...data,
            scope: scope0,
            ...(always === k.name ? { apply: 'always' as const } : {}),
            pack: { id: packId, dir: r.path ? k.path.slice(r.path.length + 1) : k.path },
            source: {
              repo: r.repo,
              path: k.path,
              ref: 'main',
              commitSha: COMMIT,
              treeSha: k.treeSha,
              url: url(r.repo, k.path),
              installedAt: iso(),
              contentHash: hash(data),
              packPath: r.path,
            },
          })
        })
        return delay(h.skillDetail(made[0]!))
      }
      const r = parse(body.ref)
      const k = r && find(r.repo, r.path)
      if (!r || !k) return fail(404, 'not_found', `a SKILL.md in ${body.ref} not found`)
      const name = body.name?.trim() || k.name
      const scope = body.scope ?? { type: 'company' as const }
      if (h.nameTaken(name, scope))
        return fail(409, 'conflict', `a skill named ${name} already exists in this scope: install it under another name`)
      const data = {
        description: k.description,
        ...(k.whenToUse ? { whenToUse: k.whenToUse } : {}),
        body: k.body,
        files: k.files,
      }
      const rec = write<SkillRecordData>('skill', mockId('skl', 900 + all('skill').length + 1), {
        name,
        ...data,
        scope,
        ...(scope.type === 'channel' && always === true ? { apply: 'always' as const } : {}),
        source: {
          repo: r.repo,
          path: k.path,
          ref: 'main',
          commitSha: COMMIT,
          treeSha: k.treeSha,
          url: url(r.repo, k.path),
          installedAt: iso(),
          contentHash: hash(data),
        },
      })
      return delay(h.skillDetail(rec))
    },
    skillUpstream: (id) => {
      const k = installed(id)
      if (!k) return fail(400, 'bad_request', "it wasn't installed from a public source")
      const up = mockUpstream(k)!
      const latest = find(k.data.source!.repo, k.data.source!.path)
      if (!latest || !up.latest || up.latest.treeSha === k.data.source!.treeSha) return delay({ upstream: up })
      const changes: SkillChange[] = []
      const field = (f: string, a: string, b: string) => {
        if (a !== b) changes.push({ field: f, kind: !a ? 'added' : !b ? 'removed' : 'changed', lines: diffLines(a, b) })
      }
      field('description', k.data.description, latest.description)
      field('whenToUse', k.data.whenToUse ?? '', latest.whenToUse ?? '')
      field('body', k.data.body, latest.body)
      const local = new Map((k.data.files ?? []).map((f) => [f.path, f.content]))
      const remote = new Map(latest.files.map((f) => [f.path, f.content]))
      for (const p of [...new Set([...local.keys(), ...remote.keys()])].sort())
        field(`file:${p}`, local.get(p) ?? '', remote.get(p) ?? '')
      return delay({
        upstream: up,
        diff: {
          commitSha: COMMIT,
          treeSha: latest.treeSha,
          url: url(k.data.source!.repo, latest.path),
          changes,
          skipped: latest.skipped ?? [],
        },
      })
    },
    updateSkillFromSource: (id, opts = {}) => {
      if (!admin()) return fail(403, 'denied', 'admins only')
      const k = installed(id)
      const latest = k && find(k.data.source!.repo, k.data.source!.path)
      if (!k || !latest) return fail(404, 'not_found', `skill ${id} not found upstream`)
      if (mockUpstream(k)!.modifiedLocally && !opts.confirm)
        return fail(409, 'conflict', `${k.data.name} was changed here since it was installed: confirm to update anyway.`)
      const data = {
        description: latest.description,
        whenToUse: latest.whenToUse,
        body: latest.body,
        files: latest.files,
      }
      const { ignoredTreeSha: _i, ...src } = k.data.source!
      return delay(
        h.skillDetail(
          write<SkillRecordData>('skill', id, {
            ...k.data,
            ...data,
            source: { ...src, commitSha: COMMIT, treeSha: latest.treeSha, updatedAt: iso(), contentHash: hash(data) },
          }),
        ),
      )
    },
    ignoreSkillUpdate: (id) => {
      if (!admin()) return fail(403, 'denied', 'admins only')
      const k = installed(id)
      const latest = k && find(k.data.source!.repo, k.data.source!.path)
      if (!k || !latest) return fail(404, 'not_found', `skill ${id} not found upstream`)
      return delay(
        h.skillDetail(
          write<SkillRecordData>('skill', id, { ...k.data, source: { ...k.data.source!, ignoredTreeSha: latest.treeSha } }),
        ),
      )
    },
  }
}
