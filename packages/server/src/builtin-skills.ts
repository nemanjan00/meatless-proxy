import { createHash } from 'node:crypto'
import { errorMessage, type Json } from '@mp/core'
import { BUILTIN_SKILLS, type BuiltinSkill } from '@mp/stdlib'
import type { Services } from './services.ts'

/** The setting that remembers what was seeded: `{ <name>: { id, hash } }`. */
export const BUILTIN_SKILLS_SETTING = 'skills.builtin'

const hashOf = (s: { description: string; whenToUse?: string | undefined; body: string }) =>
  createHash('sha256')
    .update(JSON.stringify([s.description, s.whenToUse ?? '', s.body]))
    .digest('hex')

/**
 * Seeds the harness's built-in company skills (docs/spec.md#built-in-skills), at every start (idempotent):
 *
 * - one never seeded is created (enabled);
 * - one an admin deleted stays deleted;
 * - one still exactly as seeded follows the harness's newer text;
 * - one an admin edited (or switched off) is left alone.
 */
export async function seedBuiltinSkills(
  s: Services,
  skills: readonly BuiltinSkill[] = BUILTIN_SKILLS,
): Promise<{ created: string[]; updated: string[] }> {
  const actor = { type: 'system' as const, id: 'builtin-skills' }
  const seen = ((await s.settings.get<Json>(BUILTIN_SKILLS_SETTING)) ?? {}) as Record<string, { id: string; hash: string }>
  const created: string[] = []
  const updated: string[] = []
  for (const b of skills) {
    try {
      const want = hashOf(b)
      const prev = seen[b.name]
      if (!prev) {
        const existing = (await s.skills.list({ scope: { type: 'company' } })).find((x) => x.data.name === b.name)
        const sk =
          existing ??
          (await s.skills.create(
            { name: b.name, description: b.description, whenToUse: b.whenToUse, body: b.body, scope: { type: 'company' } },
            { actor },
          ))
        seen[b.name] = { id: sk.id, hash: existing ? hashOf(existing.data) : want }
        if (!existing) created.push(b.name)
        continue
      }
      if (prev.hash === want) continue
      const cur = await s.skills.get(prev.id)
      if (!cur) continue // deleted by an admin: stays deleted
      if (hashOf(cur.data) !== prev.hash) continue // edited: theirs now
      await s.skills.update(cur.id, { description: b.description, whenToUse: b.whenToUse, body: b.body }, { actor })
      seen[b.name] = { id: cur.id, hash: want }
      updated.push(b.name)
    } catch (e) {
      s.logger.warn('could not seed a built-in skill', { skill: b.name, err: errorMessage(e) })
    }
  }
  await s.settings.set(BUILTIN_SKILLS_SETTING, seen as unknown as Json, actor)
  return { created, updated }
}
