import type * as Api from '@mp/api'
import { errorMessage } from '@mp/core'
import { Hono } from 'hono'
import { NO_MODEL, type Services } from '../services.ts'

/**
 * `GET /api/models` (everyone signed in): the provider's models for the model pickers, and the deployment
 * default (docs/spec.md#model-calls). The model client caches the list. A provider without a model list, or
 * one that fails, gives an empty list and the reason: the pickers then take any name.
 */
export function modelRoutes(s: Services): Hono {
  const app = new Hono()

  app.get('/api/models', async (c) => {
    const configured = s.model.defaultModel !== NO_MODEL
    const defaultModel = s.config.MODEL ?? (configured ? s.model.defaultModel : null)
    if (!s.model.listModels) {
      const reason = configured ? "the model provider doesn't list its models" : 'no model provider is configured'
      return c.json({ defaultModel, models: [], reason } satisfies Api.ModelList)
    }
    try {
      return c.json({ defaultModel, models: await s.model.listModels() } satisfies Api.ModelList)
    } catch (err) {
      const reason = errorMessage(err)
      s.logger.debug('model list unavailable', { err: reason })
      return c.json({ defaultModel, models: [], reason } satisfies Api.ModelList)
    }
  })

  return app
}
