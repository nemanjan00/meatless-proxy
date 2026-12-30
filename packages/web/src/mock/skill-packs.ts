import {
  type ApiRecord,
  ApiRequestError,
  type KnowledgeApi,
  type SkillPackInfo,
  type SkillPackPreview,
  type SkillRecordData,
} from '@mp/api'
import { mockId } from './data.ts'

/** Uploaded packs in the mock, like packages/server/src/knowledge/skill-packs.ts: any zip holds this made-up pack. */
const PREVIEW: SkillPackPreview = {
  name: 'canteen',
  files: 6,
  bytes: 4200,
  unused: ['hooks/hooks.json'],
  gone: [],
  skills: [
    {
      dir: 'skills/plan-the-menu',
      name: 'plan-the-menu',
      description: 'Plan a week of lunches from what is in season.',
      files: 2,
      notes: [
        { kind: 'other_tool', what: 'AskUserQuestion', file: 'skills/plan-the-menu/SKILL.md', line: 12 },
        { kind: 'script', what: 'bash bin/save-menu.sh', file: 'skills/plan-the-menu/SKILL.md', line: 30 },
      ],
    },
    { dir: 'skills/take-orders', name: 'take-orders', description: 'Collect lunch orders in a thread.', files: 1, notes: [] },
  ],
}

type Methods = Pick<KnowledgeApi, 'skillPacks' | 'previewSkillPack' | 'installSkillPack' | 'deleteSkillPack'>

export function createMockSkillPacksApi(h: {
  now(): number
  delay<T>(v: T): Promise<T>
  access(): string
  all<T>(kind: string): ApiRecord<T>[]
  write<T extends Record<string, unknown>>(kind: string, id: string, data: T): ApiRecord<T>
  remove(kind: string, id: string): void
}): Methods {
  const packs = new Map<string, Pick<SkillPackInfo, 'id' | 'name' | 'scope' | 'upload'>>()
  const members = (id: string) => h.all<SkillRecordData>('skill').filter((k) => k.data.pack?.id === id)
  const info = (p: Pick<SkillPackInfo, 'id' | 'name' | 'scope' | 'upload'>): SkillPackInfo => ({
    ...p,
    skills: members(p.id).length,
    unlisted: members(p.id).filter((k) => k.data.listed === false).length,
  })
  const denied = () => Promise.reject(new ApiRequestError(403, 'denied', 'admins only'))
  return {
    skillPacks: () => h.delay([...packs.values()].map(info)),
    previewSkillPack: (_file, o = {}) =>
      h.access() !== 'admin'
        ? denied()
        : h.delay({
            ...structuredClone(PREVIEW),
            skills: PREVIEW.skills.map((k) => ({ ...structuredClone(k), ...(o.packId ? { change: 'same' as const } : {}) })),
          }),
    installSkillPack: (file, o = {}) => {
      if (h.access() !== 'admin') return denied()
      const id = o.packId ?? mockId('skp', 800 + packs.size)
      const was = packs.get(id)
      const scope = was?.scope ?? o.scope ?? { type: 'company' as const }
      const upload = { fileName: (file as { name?: string }).name ?? 'pack.zip', uploadedAt: new Date(h.now()).toISOString() }
      packs.set(id, { id, name: was?.name ?? o.name ?? PREVIEW.name, scope, upload })
      for (const [i, k] of PREVIEW.skills.entries()) {
        const have = members(id).find((m) => m.data.pack?.dir === k.dir)
        if (have || (o.skills && !o.skills.includes(k.dir))) continue
        h.write<SkillRecordData>('skill', mockId('skl', 800 + packs.size * 10 + i), {
          name: k.name,
          description: k.description,
          body: `Steps to ${k.name.replaceAll('-', ' ')}.`,
          scope,
          pack: { id, dir: k.dir },
          ...(Array.isArray(o.listed) && !o.listed.includes(k.dir) ? { listed: false } : {}),
          ...(o.alwaysApply === k.dir ? { apply: 'always' as const } : {}),
        } as SkillRecordData)
      }
      return h.delay(info(packs.get(id)!))
    },
    deleteSkillPack: (id) => {
      if (h.access() !== 'admin') return denied()
      for (const k of members(id)) h.remove('skill', k.id)
      packs.delete(id)
      return h.delay(undefined)
    },
  }
}
