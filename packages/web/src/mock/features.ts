import { ApiRequestError, type DeepHealth, type FeatureInfo, type FeaturesApi, type FeatureView } from '@mp/api'

/** The server's flags (packages/server/src/features.ts), every one on by default. */
export const MOCK_FEATURES: FeatureInfo[] = [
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
    name: 'schedules.modelNames',
    label: 'Model-named scheduled tasks',
    description: 'A short model call names a scheduled task or follow-up made without a name.',
    whenOff: 'New tasks take the start of their instruction as their name.',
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
]

/** Feature flags over an in-memory map of overrides. */
export function createMockFeaturesApi({
  delay,
  overrides = new Map(),
}: {
  delay<T>(v: T): Promise<T>
  overrides?: Map<string, boolean>
}): FeaturesApi {
  const view = (f: FeatureInfo): FeatureView => {
    const override = overrides.get(f.name) ?? null
    return { ...f, enabled: override ?? true, default: true, override }
  }
  return {
    features: () => delay(MOCK_FEATURES.map(view)),
    setFeature: (name, enabled) => {
      const f = MOCK_FEATURES.find((x) => x.name === name)
      if (!f) return Promise.reject(new ApiRequestError(404, 'not_found', `no feature ${name}`))
      if (enabled === null) overrides.delete(name)
      else overrides.set(name, enabled)
      return delay(view(f))
    },
    deepHealth: () =>
      delay<DeepHealth>({
        ok: true,
        version: 'mock',
        revision: null,
        uptimeS: 3600,
        checks: { database: true, queue: true, migrations: true, model: true },
        errors: { windowMinutes: 5, logged: 0, runsFailed: 0, runsFinished: 12, runFailureRate: 0 },
        problems: [],
      }),
  }
}
