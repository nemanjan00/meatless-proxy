// ─── Features: switches for the newer features, and the deep health check ───
//
// Served by packages/server/src/http/features.ts. Everyone signed in reads the flags (the web UI hides
// what is off); admins change them in Settings → Features. A change applies without a redeploy.

/** A feature flag, as the server describes it. */
export interface FeatureInfo {
  /** e.g. `assistant`, `dreaming.autoApply`, `integrations.telegram`. */
  name: string
  label: string
  description: string
  /** What happens while it is off. */
  whenOff: string
}

export interface FeatureView extends FeatureInfo {
  enabled: boolean
  /** The deployment default (on, unless `FEATURES_OFF` names it). */
  default: boolean
  /** The admins' choice, null when the default applies. */
  override: boolean | null
}

/** `GET /api/health/deep`: what a deploy guard polls after an update. */
export interface DeepHealth {
  ok: boolean
  version: string
  /** The commit the image was built from (`GIT_SHA`), null when unknown. */
  revision: string | null
  /** Seconds since this process started. */
  uptimeS: number
  checks: {
    database: boolean
    queue: boolean
    migrations: boolean
    /** The model provider answered its last call (or its model list); null before any call. */
    model: boolean | null
  }
  /** Over the last `windowMinutes`: errors logged, runs failed and runs finished, and the share that failed. */
  errors: {
    windowMinutes: number
    logged: number
    runsFailed: number
    runsFinished: number
    /** runsFailed / runsFinished, 0 with no finished runs. */
    runFailureRate: number
  }
  /** Why `ok` is false. */
  problems: string[]
}

/** The routes of this section (merged into `ROUTES`). */
export const FEATURE_ROUTES = {
  features: ['GET', '/api/features'],
  setFeature: ['PUT', '/api/features/:name'],
  deepHealth: ['GET', '/api/health/deep'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface FeaturesApi {
  /** `GET /api/features` → every flag with its state (everyone signed in). */
  features(): Promise<FeatureView[]>
  /** `PUT /api/features/:name` body `{ enabled }` (null: back to the default) → the flag (admins). */
  setFeature(name: string, enabled: boolean | null): Promise<FeatureView>
  /** `GET /api/health/deep` → error rate and invariants; 503 when not ok (public, no details). */
  deepHealth(): Promise<DeepHealth>
}

type Call = <T>(
  route: keyof typeof FEATURE_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `FeaturesApi` half of `createApiClient`. */
export function featuresMethods(call: Call): FeaturesApi {
  return {
    features: () => call('features'),
    setFeature: (name, enabled) => call('setFeature', { name }, undefined, { enabled }),
    deepHealth: () => call('deepHealth'),
  }
}
