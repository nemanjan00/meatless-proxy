import type * as Api from '@mp/api'
import { NotFoundError } from '@mp/core'
import { SKILL_MAX_BYTES, type SkillPack } from '@mp/skills'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { BadRequestError } from '../http/util.ts'
import { actorOf } from '../http/views.ts'
import type { Services } from '../services.ts'
import { parseSkillScope } from './skills.ts'

/**
 * Packs of skills (docs/spec.md "Uploaded packs"): an admin uploads a zip, sees what it holds and what in it won't
 * work here, installs the skills picked, and uploads a new version later. The zip is the multipart field `file`;
 * `options` is JSON.
 */

/** The largest zip taken: what it may unpack to, and a little for its own directory. */
const MAX_ZIP_BYTES = SKILL_MAX_BYTES + 1024 * 1024

const strings = (v: unknown, name: string): string[] | undefined => {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new BadRequestError(`${name} must be a list of folders`)
  return v as string[]
}
const text = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new BadRequestError(`${name} must be a string`)
  return v
}

async function upload(c: Context): Promise<{ zip: Uint8Array; fileName: string; options: Record<string, unknown> }> {
  const tooLarge = () => new BadRequestError(`a pack can be at most ${Math.floor(MAX_ZIP_BYTES / 1024 / 1024)} MB`)
  const declared = Number(c.req.header('content-length') ?? Number.NaN)
  if (!Number.isFinite(declared) || declared > MAX_ZIP_BYTES + 256 * 1024) throw tooLarge()
  if (!(c.req.header('content-type') ?? '').startsWith('multipart/form-data'))
    throw new BadRequestError('send the zip as the `file` field of a form')
  const form = await c.req.formData()
  const file = form.get('file')
  if (!file || typeof file === 'string') throw new BadRequestError('send the zip as the `file` field of a form')
  if (file.size > MAX_ZIP_BYTES) throw tooLarge()
  let options: unknown = {}
  try {
    options = JSON.parse(String(form.get('options') ?? '{}'))
  } catch {
    throw new BadRequestError('options must be JSON')
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new BadRequestError('options must be an object')
  return {
    zip: new Uint8Array(await file.arrayBuffer()),
    fileName: file.name || 'pack.zip',
    options: options as Record<string, unknown>,
  }
}

export function skillPackRoutes(s: Services): Hono {
  const app = new Hono()
  const by = (c: Context) => ({ actor: actorOf(principalOf(c).contactId) })

  const info = async (packs: SkillPack[]): Promise<Api.SkillPackInfo[]> => {
    const skills = await s.skills.list()
    return packs.map((p) => {
      const members = skills.filter((k) => k.data.pack?.id === p.id)
      const u = p.data.upload
      return {
        id: p.id,
        name: p.data.name,
        scope: p.data.scope,
        skills: members.length,
        unlisted: members.filter((k) => k.data.listed === false).length,
        ...(u ? { upload: { fileName: u.fileName, uploadedAt: u.uploadedAt } } : {}),
      }
    })
  }

  app.get('/api/skill-packs', async (c) => c.json(await info(await s.skills.listPacks())))

  app.post('/api/skill-packs/preview', async (c) => {
    const { zip, fileName, options } = await upload(c)
    const packId = text(options.packId, 'packId')
    return c.json((await s.skillUploads.preview(zip, { fileName, ...(packId ? { packId } : {}) })) satisfies Api.SkillPackPreview)
  })

  app.post('/api/skill-packs', async (c) => {
    const { zip, fileName, options: o } = await upload(c)
    const packId = text(o.packId, 'packId')
    const name = text(o.name, 'name')
    const always = text(o.alwaysApply, 'alwaysApply')
    const scope = await parseSkillScope(s, o.scope)
    const skills = strings(o.skills, 'skills')
    const listed = o.listed === 'all' ? 'all' : strings(o.listed, 'listed')
    const pack = await s.skillUploads.install(
      zip,
      {
        fileName,
        ...(packId ? { packId } : {}),
        ...(name ? { name } : {}),
        ...(scope ? { scope } : {}),
        ...(skills ? { skills } : {}),
        ...(listed ? { listed } : {}),
        ...(always !== undefined ? { alwaysApply: always } : {}),
        ...(o.confirm === true ? { confirm: true } : {}),
      },
      by(c),
    )
    return c.json((await info([pack]))[0]!, packId ? 200 : 201)
  })

  app.delete('/api/skill-packs/:id', async (c) => {
    const pack = await s.skills.getPack(c.req.param('id'))
    if (!pack) throw new NotFoundError('skill pack', c.req.param('id'))
    await s.skills.removePack(pack.id, by(c))
    return c.body(null, 204)
  })

  return app
}
