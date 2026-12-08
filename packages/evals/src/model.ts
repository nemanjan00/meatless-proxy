import { errorMessage } from '@mp/core'
import type { ModelClient } from '@mp/model'
import { openAiModel } from '@mp/model-openai'
import type { ModelEnv } from './env.ts'

export interface EvalModelOptions {
  /** Sent with every request that sets none (default 0, as repeatable as the provider allows). null: never sent. */
  temperature?: number | null
  /** Provider retries after the first attempt, on 429, 5xx and timeouts (default 1). */
  maxRetries?: number
  /** Per attempt (default 170 s). */
  timeoutMs?: number
}

/** Errors that say the provider or the model won't take a temperature. */
const NO_TEMPERATURE = /temperature/i

/**
 * The real model for an eval app: the OpenAI-compatible provider from `env`, at temperature 0 and with few
 * retries, so a run is as repeatable as the provider makes it and a failing provider fails the scenario quickly.
 * A model that refuses a temperature gets requests without one from then on.
 */
export function evalModel(env: ModelEnv, opts: EvalModelOptions = {}): ModelClient {
  const inner = openAiModel({
    baseUrl: env.OPENAI_BASE_URL,
    apiKey: env.OPENAI_API_KEY,
    model: env.MODEL,
    maxRetries: opts.maxRetries ?? 1,
    timeoutMs: opts.timeoutMs ?? 170_000,
    // Prompt cache markers, as the server turns them on for Claude models (MODEL_CACHE_MARKERS=auto).
    cacheMarkers: /claude/i.test(env.MODEL),
  })
  const temperature = opts.temperature === undefined ? 0 : opts.temperature
  let sendTemperature = temperature !== null
  return {
    defaultModel: inner.defaultModel,
    async complete(req) {
      if (!sendTemperature || req.temperature !== undefined) return inner.complete(req)
      try {
        return await inner.complete({ ...req, temperature: temperature! })
      } catch (err) {
        if (!NO_TEMPERATURE.test(errorMessage(err))) throw err
        sendTemperature = false
        return inner.complete(req)
      }
    },
    ...(inner.capabilities ? { capabilities: (m?: string) => inner.capabilities!(m) } : {}),
    ...(inner.listModels ? { listModels: () => inner.listModels!() } : {}),
  }
}

/** EVAL_TEMPERATURE: a number, or `off` to send none. Default 0. */
export function temperatureFromEnv(v: string | undefined): number | null {
  if (v === undefined || v === '') return 0
  if (/^(off|none|unset)$/i.test(v)) return null
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error(`EVAL_TEMPERATURE must be a number from 0 to 2, or off (got ${v})`)
  return n
}
