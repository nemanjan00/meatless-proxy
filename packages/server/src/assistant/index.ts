import type { AssistantChange, AssistantSendResult, AssistantThread, DocContent, DocInfo } from '@mp/api'
import { NotFoundError } from '@mp/core'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { jsonBody } from '../http/util.ts'
import type { Services } from '../services.ts'
import { AssistantApiCaller } from './api-calls.ts'
import { DocsIndex } from './docs.ts'
import { type ProposalSink, noProposals } from './proposals.ts'
import { AssistantService } from './service.ts'
import { registerAssistantTools } from './tools.ts'

export * from './api-calls.ts'
export * from './constants.ts'
export * from './docs.ts'
export * from './prompt.ts'
export * from './proposals.ts'
export * from './service.ts'

export interface AssistantOptions {
  /** The HTTP app (`app.fetch`): the assistant's API calls go through it, as the person. */
  fetch: (req: Request) => Response | Promise<Response>
  /** The app's routes (`app.routes`), for `assistant.api_routes`. */
  routes: () => { method: string; path: string }[]
  /** The repository root the docs are read from (default: this checkout's, or the image's /app). */
  docsRoot?: string
  /** Where approvals of proposed changes go (default: none yet, see src/assistant/proposals.ts). */
  proposals?: ProposalSink
}

export interface Assistant {
  service: AssistantService
  docs: DocsIndex
  /** `/api/assistant…` and `/api/docs…`. */
  routes: Hono
  /** Plugs in the proposals mechanism (the HR/proposals work): `assistant.propose_change` files with it from then on. */
  setProposals(sink: ProposalSink): void
}

/**
 * The dashboard assistant (docs/spec.md#the-dashboard-assistant): its tools, its service and its routes.
 * Called by the composition root once the HTTP app exists.
 */
export function registerAssistant(s: Services, opts: AssistantOptions): Assistant {
  const base = s.config.PUBLIC_URL ? new URL(s.config.PUBLIC_URL).origin : 'http://127.0.0.1'
  const api = new AssistantApiCaller(s, opts.fetch, base)
  const service = new AssistantService(s, api)
  const docs = new DocsIndex(opts.docsRoot)
  let proposals = opts.proposals ?? noProposals
  registerAssistantTools(s, { service, api, docs, proposals: () => proposals, routes: opts.routes })

  const app = new Hono()
  const me = (c: Parameters<typeof principalOf>[0]) => principalOf(c).contactId
  app.get('/api/assistant', async (c) => c.json((await service.thread(me(c))) satisfies AssistantThread))
  app.post('/api/assistant/messages', async (c) =>
    c.json((await service.send(me(c), (await jsonBody(c)) as never)) satisfies AssistantSendResult, 201),
  )
  app.post('/api/assistant/reset', async (c) => {
    await service.reset(me(c))
    return c.json((await service.thread(me(c))) satisfies AssistantThread)
  })
  app.post('/api/assistant/changes/:id/confirm', async (c) =>
    c.json((await service.confirm(me(c), c.req.param('id'))) satisfies AssistantChange),
  )
  app.post('/api/assistant/changes/:id/cancel', async (c) =>
    c.json((await service.cancel(me(c), c.req.param('id'))) satisfies AssistantChange),
  )
  app.get('/api/docs', (c) => c.json(docs.list() satisfies DocInfo[]))
  app.get('/api/docs/:name', (c) => {
    const doc = docs.get(c.req.param('name'))
    if (!doc) throw new NotFoundError('doc', c.req.param('name'))
    return c.json(doc satisfies DocContent)
  })

  return {
    service,
    docs,
    routes: app,
    setProposals: (sink) => {
      proposals = sink
    },
  }
}
