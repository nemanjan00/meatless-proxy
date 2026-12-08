import type { ModelList, ModelsApi } from '@mp/api'

/** What the Kimi coding endpoint lists (docs/spec.md#model-calls), with the metadata it gives. */
export const MOCK_MODELS: ModelList = {
  defaultModel: 'kimi-k2-7-code',
  models: [
    { id: 'k3', ownedBy: 'moonshot', contextLength: 131_072, inputModalities: ['text', 'image'] },
    { id: 'k3-256k', ownedBy: 'moonshot', contextLength: 262_144, inputModalities: ['text', 'image'] },
    { id: 'kimi-for-coding', ownedBy: 'moonshot', contextLength: 262_144, inputModalities: ['text'] },
    { id: 'kimi-for-coding-highspeed', ownedBy: 'moonshot', contextLength: 262_144, inputModalities: ['text'] },
    { id: 'kimi-k2-7-code', ownedBy: 'moonshot', contextLength: 262_144, inputModalities: ['text', 'image'] },
  ],
}

/** `GET /api/models` over a fixed list. */
export function createMockModelsApi({ delay }: { delay<T>(v: T): Promise<T> }): ModelsApi {
  return {
    models: () => delay(structuredClone(MOCK_MODELS)),
  }
}
