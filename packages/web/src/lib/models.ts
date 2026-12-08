import type { ApiClient, ModelList, ModelOption } from '@mp/api'
import { useEffect, useState } from 'react'
import { useApi } from '@/lib/api.tsx'

/** How long the page keeps the list (the server caches the provider's for 10 minutes). */
const KEEP_MS = 60_000

const cache = new WeakMap<ApiClient, { at: number; promise: Promise<ModelList> }>()

/** `GET /api/models`, shared by every picker on the page; a failed request answers an empty list with the reason. */
export function loadModels(api: ApiClient, now: number = Date.now()): Promise<ModelList> {
  const hit = cache.get(api)
  if (hit && now - hit.at < KEEP_MS) return hit.promise
  const promise = api
    .models()
    .catch((err): ModelList => ({ defaultModel: null, models: [], reason: err instanceof Error ? err.message : String(err) }))
  cache.set(api, { at: now, promise })
  return promise
}

/** The provider's models and the deployment default; undefined while loading. */
export function useModels(): ModelList | undefined {
  const api = useApi()
  const [list, setList] = useState<ModelList | undefined>(undefined)
  useEffect(() => {
    let live = true
    loadModels(api).then((l) => live && setList(l))
    return () => {
      live = false
    }
  }, [api])
  return list
}

/** A short line on a model: its context window and whether it takes images, as far as the provider says. */
export function modelDetail(m: ModelOption): string {
  const bits: string[] = []
  if (m.contextLength) bits.push(`${formatContext(m.contextLength)} context`)
  if (m.inputModalities?.includes('image')) bits.push('images')
  return bits.join(' · ')
}

/** 262144 → `256k`, 1000000 → `1M`: context windows are usually powers of two or round numbers. */
export function formatContext(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}k`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

/**
 * Whether a typed model name is one the provider lists. Undefined when that can't be told (no name, the list
 * isn't loaded or the provider has none): then nothing is said about it.
 */
export function isListed(value: string, list: ModelList | undefined): boolean | undefined {
  const v = value.trim()
  if (!v || !list?.models.length) return undefined
  return list.models.some((m) => m.id === v)
}
