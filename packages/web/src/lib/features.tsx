import type { FeatureView } from '@mp/api'
import { createContext, type ReactNode, useCallback, useContext, useMemo } from 'react'
import { useLoad } from '@/lib/api.tsx'

/**
 * Feature flags in the browser (docs/spec.md "Feature flags"): read once per app shell, again after an
 * admin changes one in Settings → Features. A flag that is off hides its feature here; the server refuses
 * it anyway.
 */
export interface FeaturesState {
  /** Every flag; undefined while loading. */
  list: FeatureView[] | undefined
  /** Whether a flag is on. Unknown flags, and every flag while loading or when the list can't be read, count as on. */
  enabled(name: string): boolean
  reload(): void
}

const Ctx = createContext<FeaturesState | null>(null)

/** The flags, or null outside the app shell (pages rendered on their own in tests: everything on). */
export function useFeatures(): FeaturesState | null {
  return useContext(Ctx)
}

/** Whether a flag is on (on outside the app shell). */
export function useFeature(name: string): boolean {
  return useFeatures()?.enabled(name) ?? true
}

export function FeaturesProvider({ children }: { children: ReactNode }) {
  const loaded = useLoad((a) => a.features().catch(() => [] as FeatureView[]), [])
  const list = loaded.data
  const enabled = useCallback((name: string) => list?.find((f) => f.name === name)?.enabled ?? true, [list])
  const value = useMemo<FeaturesState>(() => ({ list, enabled, reload: loaded.reload }), [list, enabled, loaded.reload])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
