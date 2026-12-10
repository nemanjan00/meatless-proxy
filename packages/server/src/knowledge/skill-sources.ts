import type * as Api from '@mp/api'
import { ConflictError, NotFoundError, isMpError } from '@mp/core'
import { type CatalogSkill, type Skill, type SkillScope, formatSourceRef, parseSourceRef } from '@mp/skills'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { BadRequestError, jsonBody, requireString } from '../http/util.ts'
import { actorOf } from '../http/views.ts'
import type { Services } from '../services.ts'
import { SettingNames } from '../settings.ts'
import { SkillViews, parseSkillScope, upstreamView } from './skills.ts'

/**
 * Public skill sources (docs/spec.md "Public skill sources", `@mp/api` knowledge.ts): the catalog of
 * skills in public GitHub repositories, installing one as a normal skill with its provenance, and
 * updating installed ones. Everyone signed in browses the catalog; members preview and inspect any
 * repository; admins change the sources, install, update and ignore updates (see guard-rules.ts).
 * Nothing fetched is ever run: a skill is text an employee reads, marked as external.
 */

/** The most sources an admin may configure. */
export const MAX_SKILL_SOURCES = 20

const key = (repo: string, path: string) => `${repo}:${path}`

/** Where each source skill is installed here, by `repo:path`. */
async function installsOf(s: Services, v: SkillViews): Promise<Map<string, Api.CatalogInstall[]>> {
  const out = new Map<string, Api.CatalogInstall[]>()
  for (const k of v.skills) {
    const src = k.data.source
    if (!src) continue
    const st = await s.skillSources.status(k, { cachedOnly: true })
    const pid = k.data.scope.type === 'project' ? k.data.scope.projectId : undefined
    const project = pid ? (v.names.ref('project', pid) ?? { id: pid, name: pid }) : null
    const channel = k.data.scope.type === 'channel' ? v.channel(k.data.scope.place) : null
    const list = out.get(key(src.repo, src.path)) ?? []
    list.push({
      skillId: k.id,
      name: k.data.name,
      project: project ? { id: project.id, name: project.name } : null,
      ...(channel ? { channel } : {}),
      updateAvailable: st?.updateAvailable ?? false,
    })
    out.set(key(src.repo, src.path), list)
  }
  return out
}

const item = (k: CatalogSkill, installs: Map<string, Api.CatalogInstall[]>): Api.CatalogItem => ({
  ...k,
  installed: installs.get(key(k.repo, k.path)) ?? [],
})

/** Reads a source the way people write it, as a 400 when it isn't one. */
function sourceRef(raw: unknown, name = 'ref') {
  try {
    return parseSourceRef(requireString(raw, name))
  } catch (e) {
    if (isMpError(e, 'validation')) throw new BadRequestError(e.message)
    throw e
  }
}

export function skillSourceRoutes(s: Services): Hono {
  const app = new Hono()
  const actor = (c: Context) => actorOf(principalOf(c).contactId)

  const settings = async (): Promise<Api.SkillSourcesSettings> => {
    const set = await s.settings.get<string[]>(SettingNames.skillSources)
    const token = !!((await s.secrets.resolve(['GITHUB_TOKEN'], {})).GITHUB_TOKEN ?? s.config.GITHUB_TOKEN)
    return { sources: set ?? s.config.SKILL_SOURCES, defaults: s.config.SKILL_SOURCES, token }
  }

  const catalog = async (refresh: boolean, q: { text?: string; source?: string } = {}): Promise<Api.SkillCatalog> => {
    const index = await s.skillSources.index({ refresh })
    const v = await SkillViews.load(s)
    const installs = await installsOf(s, v)
    const words = (q.text ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const skills = index
      .filter((src) => !q.source || src.source === q.source)
      .flatMap((src) => src.skills)
      .filter((k) => words.every((w) => `${k.name} ${k.description} ${k.whenToUse ?? ''} ${k.path}`.toLowerCase().includes(w)))
      .map((k) => item(k, installs))
    return {
      sources: index.map((src) => ({
        source: src.source,
        repo: src.repo,
        ...(src.ref ? { ref: src.ref } : {}),
        ...(src.path ? { path: src.path } : {}),
        ...(src.commitSha ? { commitSha: src.commitSha } : {}),
        ...(src.fetchedAt ? { fetchedAt: src.fetchedAt } : {}),
        count: src.skills.length,
        ...(src.error ? { error: src.error } : {}),
        ...(src.truncated ? { truncated: true } : {}),
      })),
      skills,
    }
  }

  const detail = async (k: Skill) => (await SkillViews.load(s)).detail(k)

  app.get('/api/skill-sources', async (c) => c.json(await settings()))

  app.put('/api/skill-sources', async (c) => {
    const body = await jsonBody<{ sources?: unknown }>(c)
    if (!Array.isArray(body.sources) || body.sources.some((x) => typeof x !== 'string'))
      throw new BadRequestError('sources must be a list of owner/repo[@ref][/path]')
    const out: string[] = []
    for (const raw of body.sources as string[]) {
      if (!raw.trim()) continue
      const ref = formatSourceRef(sourceRef(raw, 'source'))
      if (!out.includes(ref)) out.push(ref)
    }
    if (out.length > MAX_SKILL_SOURCES) throw new BadRequestError(`at most ${MAX_SKILL_SOURCES} sources`)
    await s.settings.set(SettingNames.skillSources, out, actor(c))
    return c.json(await settings())
  })

  app.get('/api/skill-catalog', async (c) => {
    const q = c.req.query()
    return c.json(await catalog(false, { ...(q.text ? { text: q.text } : {}), ...(q.source ? { source: q.source } : {}) }))
  })

  app.post('/api/skill-catalog/refresh', async (c) => c.json(await catalog(true)))

  app.get('/api/skill-catalog/inspect', async (c) => {
    const r = sourceRef(c.req.query('ref'))
    const found = await s.skillSources.inspect(formatSourceRef(r))
    const installs = await installsOf(s, await SkillViews.load(s))
    return c.json(found.skills.map((k) => item(k, installs)) satisfies Api.CatalogItem[])
  })

  app.get('/api/skill-catalog/preview', async (c) => {
    const r = sourceRef(c.req.query('ref'))
    const f = await s.skillSources.fetch({ repo: r.repo, ...(r.ref ? { ref: r.ref } : {}), path: r.path ?? '' })
    const installs = await installsOf(s, await SkillViews.load(s))
    const { content, body, ...meta } = f
    return c.json({
      ...item(meta, installs),
      body,
      content: content.map((x) => ({ path: x.path, content: x.content ?? '' })),
    } satisfies Api.SkillPreview)
  })

  app.post('/api/skill-catalog/install', async (c) => {
    const body = await jsonBody<{ ref?: unknown; scope?: unknown; name?: unknown; pack?: unknown; alwaysApply?: unknown }>(c)
    if (body.pack !== undefined && typeof body.pack !== 'boolean') throw new BadRequestError('pack must be true or false')
    const r = sourceRef(body.ref)
    const scope: SkillScope = (await parseSkillScope(s, body.scope)) ?? { type: 'company' }
    const always = body.alwaysApply
    if (always !== undefined && always !== null && typeof always !== 'boolean' && typeof always !== 'string')
      throw new BadRequestError('alwaysApply is true, or for a pack the name of one of its skills')
    if ((always === true || (typeof always === 'string' && always.trim())) && scope.type !== 'channel')
      throw new BadRequestError('only a channel skill can apply always')
    const alwaysApply = typeof always === 'string' ? always.trim() || undefined : always === true ? true : undefined
    if (body.name !== undefined && typeof body.name !== 'string') throw new BadRequestError('name must be a string')
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined
    try {
      const k = await s.skillSources.install(
        {
          repo: r.repo,
          ...(r.ref ? { ref: r.ref } : {}),
          path: r.path ?? '',
          scope,
          ...(name ? { name } : {}),
          ...(body.pack === true ? { pack: true } : {}),
          ...(alwaysApply !== undefined ? { alwaysApply } : {}),
        },
        { actor: actor(c) },
      )
      return c.json(await detail(k), 201)
    } catch (e) {
      if (isMpError(e, 'conflict') && /already exists/.test(e.message))
        throw new ConflictError(`${e.message}: install it under another name`)
      throw e
    }
  })

  app.get('/api/skills/:id/upstream', async (c) => {
    const k = await s.skills.get(c.req.param('id'))
    if (!k) throw new NotFoundError('skill', c.req.param('id'))
    const st = await s.skillSources.status(k)
    if (!st) throw new BadRequestError(`${k.data.name} wasn't installed from a public source`)
    const out: Api.SkillUpdateView = { upstream: upstreamView(st) }
    if (st.latest?.treeSha && st.latest.treeSha !== st.source.treeSha && !st.missing && !st.error) {
      const d = await s.skillSources.diff(k.id)
      out.diff = { ...d.upstream, changes: d.changes, skipped: d.skipped }
    }
    return c.json(out)
  })

  app.post('/api/skills/:id/upstream/update', async (c) => {
    const body = await jsonBody<{ confirm?: unknown }>(c)
    if (body.confirm !== undefined && typeof body.confirm !== 'boolean')
      throw new BadRequestError('confirm must be true or false')
    const k = await s.skillSources.update(c.req.param('id'), { confirm: body.confirm === true, actor: actor(c) })
    return c.json(await detail(k))
  })

  app.post('/api/skills/:id/upstream/ignore', async (c) => {
    const k = await s.skillSources.ignore(c.req.param('id'), { actor: actor(c) })
    return c.json(await detail(k))
  })

  return app
}
