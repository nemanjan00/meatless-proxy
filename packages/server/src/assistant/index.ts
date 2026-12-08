import type { AssistantChange, AssistantSendResult, AssistantThread, DocContent, DocInfo } from '@mp/api'
import { NotFoundError } from '@mp/core'
import { beforeToolCall } from '@mp/runner'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { jsonBody } from '../http/util.ts'
import type { Services } from '../services.ts'
import { AssistantApiCaller } from './api-calls.ts'
import { DocsIndex } from './docs.ts'
import { ASSISTANT_EMPLOYEE_ID, ASSISTANT_PROPOSAL_TOOLS, ASSISTANT_ROLE } from './constants.ts'
import { AssistantService } from './service.ts'
import { registerAssistantTools } from './tools.ts'

export * from './api-calls.ts'
export * from './ask.ts'
export * from './constants.ts'
export * from './docs.ts'
export * from './prompt.ts'
export * from './service.ts'

export interface AssistantOptions {
  /** The HTTP app (`app.fetch`): the assistant's API calls go through it, as the person. */
  fetch: (req: Request) => Response | Promise<Response>
  /** The app's routes (`app.routes`), for `assistant.api_routes`. */
  routes: () => { method: string; path: string }[]
  /** The repository root the docs are read from (default: this checkout's, or the image's /app). */
  docsRoot?: string
}

export interface Assistant {
  service: AssistantService
  docs: DocsIndex
  /** `/api/assistant…` and `/api/docs…`. */
  routes: Hono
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
  registerAssistantTools(s, { service, api, docs, routes: opts.routes })
  guardProposals(s)
  guardContextTools(s)
  // Its prompt is rebuilt before each run (the employees, the person's access), like an employee's.
  s.assistantPrompt = (session, stored) => service.currentPrompt(session, stored)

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

  return { service, docs, routes: app }
}

/**
 * The employee tools act for whoever asked for the run (`requesterId`): in an assistant conversation
 * that has to be the person it is for. A run started by something else there (an admin's decision on
 * a proposal, delivered back to the conversation) may not read employees in that admin's name. Except
 * `proposals.status`: it shows only the conversation's person's proposals anyway, so such a run may
 * look one up. (The assistant never drafts proposals: HR does, see `ASSISTANT_PROPOSAL_TOOLS`.)
 */
export function guardProposals(s: Services): () => void {
  const proposalTools = new Set<string>(ASSISTANT_PROPOSAL_TOOLS.filter((t) => t !== 'proposals.status'))
  return s.hooks.on(beforeToolCall, async ({ run, session, tool }) => {
    if (!proposalTools.has(tool.name) || session.data.employeeId !== ASSISTANT_EMPLOYEE_ID) return undefined
    const person = session.data.meta?.assistantFor
    if (typeof person === 'string' && run.data.requesterId === person) return undefined
    return {
      deny: 'only the person this conversation is for can have you look up employees, in a message they sent: wait for one',
    }
  })
}

/**
 * The context tools in an assistant conversation (`ASSISTANT_CONTEXT_TOOLS`) read only the person's own
 * conversations. Those tools let a session read any session of its employee, and the assistant is one
 * employee id shared by everyone's conversations: reading another person's would leak it.
 */
export function guardContextTools(s: Services): () => void {
  const deny = { deny: "only this person's own assistant conversations can be read" }
  return s.hooks.on(beforeToolCall, async ({ session, tool, args }) => {
    if (session.data.employeeId !== ASSISTANT_EMPLOYEE_ID) return undefined
    if (tool.name !== 'sessions.restore' && tool.name !== 'sessions.contents') return undefined
    const person = session.data.meta?.assistantFor
    const a = (args ?? {}) as { sessionId?: unknown; entryId?: unknown; pointerEntryId?: unknown }
    const theirs = async (sessionId: unknown) => {
      if (typeof sessionId !== 'string' || sessionId === session.id) return true
      const other = await s.sessions.get(sessionId)
      return (
        !!other &&
        other.data.employeeId === ASSISTANT_EMPLOYEE_ID &&
        typeof person === 'string' &&
        other.data.meta?.assistantFor === person &&
        String(other.data.meta?.role ?? '').startsWith(ASSISTANT_ROLE)
      )
    }
    if (tool.name === 'sessions.contents') return (await theirs(a.sessionId)) ? undefined : deny
    const id = typeof a.entryId === 'string' ? a.entryId : typeof a.pointerEntryId === 'string' ? a.pointerEntryId : null
    if (!id) return undefined
    // A tool call id or a pointer of this run resolves in this conversation; an entry id names its session.
    const entry = await s.store.entries.get(id)
    if (!entry) return undefined
    return (await theirs(entry.meta.sessionId)) ? undefined : deny
  })
}
