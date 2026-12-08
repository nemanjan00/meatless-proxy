// ─── Models: what the model provider serves, for the model pickers ──────────
//
// Served by packages/server/src/http/models.ts. Everyone signed in. The list comes from the
// provider's `GET /models` (OpenAI-compatible), cached by the server; providers may also serve
// models they don't list, so a picker still accepts any name.

/** A model the provider lists. Only `id` is always there. */
export interface ModelOption {
  /** The name requests use, e.g. `model-large`. */
  id: string
  /** A display name, when the provider gives one. */
  name?: string
  /** Who serves or made it, e.g. `system` or `openai`. */
  ownedBy?: string
  /** Context window in tokens, when the provider says. */
  contextLength?: number
  /** What it takes as input, e.g. `['text', 'image']`, when the provider says. */
  inputModalities?: string[]
  /** Unix seconds, when the provider says. */
  created?: number
}

export interface ModelList {
  /** The deployment's default model (`MODEL`): what an employee without its own model uses. Null when none is set. */
  defaultModel: string | null
  /** The provider's models, sorted by id. Empty when the provider has no list or it couldn't be read. */
  models: ModelOption[]
  /** Why `models` is empty: the provider has no model list, or reading it failed. */
  reason?: string
}

/** The routes of this section (merged into `ROUTES`). */
export const MODEL_ROUTES = {
  models: ['GET', '/api/models'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ModelsApi {
  /** `GET /api/models` → the provider's models and the deployment default; never fails because the provider does. */
  models(): Promise<ModelList>
}

type Call = <T>(
  route: keyof typeof MODEL_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ModelsApi` half of `createApiClient`. */
export function modelsMethods(call: Call): ModelsApi {
  return {
    models: () => call('models'),
  }
}
