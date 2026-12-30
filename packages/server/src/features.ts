import type * as Api from '@mp/api'
import { type Clock, DeniedError, type Json } from '@mp/core'
import type { SkillSources } from '@mp/skills'
import type { Actor } from '@mp/store'
import type { Settings } from './settings.ts'

/**
 * Feature flags (docs/spec.md "Feature flags"): switches for the newer features, so an admin can turn
 * one off in Settings → Features without a redeploy. Each flag's default comes from the environment
 * (`FEATURES_OFF`, a comma-separated list of names; every flag is on otherwise, except `FEATURES_DEFAULT_OFF`, which
 * only an admin turns on); an admin's choice is
 * kept in the `features` setting (`{ name: boolean }`) and wins over the default. A flag that is off
 * leaves its feature inert and the feature says so: its routes answer 403 with "turned off in Settings →
 * Features", its tools are hidden, its scheduled work skips.
 *
 * Reads are cached for `cacheMs` (default 5 s) per process, so every instance sees a change within that
 * time; a change made through this process is seen at once.
 */

export const FEATURES_SETTING = 'features'

export const FEATURE_LIST: readonly Api.FeatureInfo[] = [
  {
    name: 'assistant',
    label: 'Dashboard assistant',
    description: 'The assistant sidebar (⌘J) that answers questions about the app and proposes changes.',
    whenOff: 'The sidebar is hidden and its API refuses new messages.',
  },
  {
    name: 'dreaming',
    label: 'Dreaming',
    description: "The nightly review of each employee's memories: duplicates, outdated facts, over-broad rules.",
    whenOff: 'No dreaming runs, scheduled or by hand. Past runs and their Undo stay.',
  },
  {
    name: 'dreaming.autoApply',
    label: 'Dreaming applies changes',
    description: 'Dreaming changes memories on its own (reversibly), as DREAMING_APPLY and the per-employee override say.',
    whenOff: 'Dreaming only proposes, as with DREAMING_APPLY=none.',
  },
  {
    name: 'housekeeping.review',
    label: 'Housekeeping review',
    description: "The weekly review of how each employee's work went: stuck runs, failing tools, missing access.",
    whenOff: 'No review runs, scheduled or by hand.',
  },
  {
    name: 'housekeeping.learning',
    label: 'Learning from work',
    description:
      'The weekly review drafts skills, or changes to them, from corrections and feedback. An admin approves each one before anyone uses it.',
    whenOff: 'The review drafts no skills. Drafts already waiting can still be approved.',
  },
  {
    name: 'integrations.telegram',
    label: 'Telegram',
    description: 'The Telegram integration: its webhook, tools and setup.',
    whenOff: 'Telegram webhooks are refused and employees no longer see its tools.',
  },
  {
    name: 'skills.publicSources',
    label: 'Public skill sources',
    description: 'Browsing, installing and updating skills from public GitHub repositories.',
    whenOff: 'The catalog, installs and updates are refused. Installed skills keep working.',
  },
  {
    name: 'skills.run_scripts',
    label: 'Run skill scripts',
    description:
      'Employees may run scripts that skills ship (in their folders under /skills), only inside an environment (env.exec). Off by default: installed skills are code written by others.',
    whenOff: 'Skill folders stay readable everywhere, and skills.load tells employees not to run the scripts in them.',
  },
  {
    name: 'secrets.capture',
    label: 'Catch keys pasted in chat',
    description:
      'API keys and passwords people paste in messages are saved as secrets and replaced by their name before an employee, the history or the logs see them. Employees use them by name.',
    whenOff: 'Pasted keys reach the employee and the history as written. Keys caught earlier stay saved and masked.',
  },
  {
    name: 'thumbnails',
    label: 'Page thumbnails',
    description:
      'Pictures of artifacts and apps for the galleries, taken in a short-lived headless browser with no network after each new version or release.',
    whenOff: 'No new pictures are taken and the galleries show the drawn placeholders.',
  },
  {
    name: 'schedules.modelNames',
    label: 'Model-named scheduled tasks',
    description: 'A short model call names a scheduled task or follow-up made without a name.',
    whenOff: 'New tasks take the start of their instruction as their name.',
  },
]

export type FeatureName =
  | 'assistant'
  | 'dreaming'
  | 'dreaming.autoApply'
  | 'housekeeping.review'
  | 'housekeeping.learning'
  | 'integrations.telegram'
  | 'skills.publicSources'
  | 'skills.run_scripts'
  | 'schedules.modelNames'
  | 'secrets.capture'
  | 'thumbnails'

export const FEATURE_NAMES = FEATURE_LIST.map((f) => f.name) as FeatureName[]

/** Flags that are off unless an admin turns them on (Settings → Features); `FEATURES_OFF` doesn't matter for them. */
export const FEATURES_DEFAULT_OFF: readonly FeatureName[] = ['skills.run_scripts']

export const isFeatureName = (v: unknown): v is FeatureName => typeof v === 'string' && FEATURE_NAMES.includes(v as FeatureName)

export interface Features {
  /** Whether a flag is on: the admins' choice, else the environment's default. */
  enabled(name: FeatureName): Promise<boolean>
  /** Throws a `DeniedError` that says the feature is turned off, when it is. */
  require(name: FeatureName): Promise<void>
  /** Every flag with its state, default and override. */
  list(): Promise<Api.FeatureView[]>
  /** Sets an override, or with `null` goes back to the default. */
  set(name: FeatureName, enabled: boolean | null, actor?: Actor): Promise<Api.FeatureView>
}

/** The message of a feature that is off. */
export const featureOffMessage = (name: FeatureName) =>
  `${FEATURE_LIST.find((f) => f.name === name)?.label ?? name} is turned off (Settings → Features)`

export function createFeatures(d: {
  settings: Settings
  clock: Clock
  /** Names that default to off (`FEATURES_OFF`). Unknown names are ignored. */
  off?: readonly string[]
  cacheMs?: number
}): Features {
  const cacheMs = d.cacheMs ?? 5000
  const defaults = Object.fromEntries(
    FEATURE_NAMES.map((n) => [n, !(d.off ?? []).includes(n) && !FEATURES_DEFAULT_OFF.includes(n)]),
  ) as Record<FeatureName, boolean>
  let cached: { at: number; value: Partial<Record<FeatureName, boolean>> } | null = null

  const overrides = async (): Promise<Partial<Record<FeatureName, boolean>>> => {
    const now = d.clock.now()
    if (cached && now - cached.at < cacheMs) return cached.value
    const raw = await d.settings.get(FEATURES_SETTING)
    const value: Partial<Record<FeatureName, boolean>> = {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      for (const [k, v] of Object.entries(raw)) if (isFeatureName(k) && typeof v === 'boolean') value[k] = v
    cached = { at: now, value }
    return value
  }

  const view = (f: Api.FeatureInfo, o: Partial<Record<FeatureName, boolean>>): Api.FeatureView => {
    const name = f.name as FeatureName
    const override = o[name] ?? null
    return { ...f, enabled: override ?? defaults[name], default: defaults[name], override }
  }

  const features: Features = {
    async enabled(name) {
      return (await overrides())[name] ?? defaults[name]
    },
    async require(name) {
      if (!(await features.enabled(name))) throw new DeniedError(featureOffMessage(name), { feature: name })
    },
    async list() {
      const o = await overrides()
      return FEATURE_LIST.map((f) => view(f, o))
    },
    async set(name, enabled, actor) {
      cached = null
      const next = { ...(await overrides()) }
      if (enabled === null) delete next[name]
      else next[name] = enabled
      await d.settings.set(FEATURES_SETTING, next as Json, actor)
      cached = { at: d.clock.now(), value: next }
      return view(FEATURE_LIST.find((f) => f.name === name)!, next)
    },
  }
  return features
}

/**
 * Public skill sources behind `skills.publicSources`: reading GitHub (the catalog, search, inspect, fetch)
 * and installing or updating are refused while it is off. What was installed, and its cached status, stay.
 */
export function gatedSkillSources(features: Pick<Features, 'require' | 'enabled'>, inner: SkillSources): SkillSources {
  const gate =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      await features.require('skills.publicSources')
      return fn(...a)
    }
  return {
    configured: () => inner.configured(),
    cachedIndex: () => inner.cachedIndex(),
    // While off, an installed skill's status is what was last read: nothing goes to GitHub.
    status: async (skill, opts) =>
      inner.status(skill, opts?.cachedOnly || (await features.enabled('skills.publicSources')) ? opts : { cachedOnly: true }),
    ignore: (id, opts) => inner.ignore(id, opts),
    index: gate((opts?: { refresh?: boolean }) => inner.index(opts)),
    search: gate((q: string, opts?: { source?: string; limit?: number }) => inner.search(q, opts)),
    inspect: gate((input: string) => inner.inspect(input)),
    fetch: gate((input: Parameters<SkillSources['fetch']>[0], opts?: { fresh?: boolean }) => inner.fetch(input, opts)),
    planPack: gate((input: Parameters<SkillSources['planPack']>[0]) => inner.planPack(input)),
    install: gate((input: Parameters<SkillSources['install']>[0], opts?: { actor?: Actor }) => inner.install(input, opts)),
    diff: gate((id: string) => inner.diff(id)),
    update: gate((id: string, opts?: { confirm?: boolean; actor?: Actor }) => inner.update(id, opts)),
  }
}
