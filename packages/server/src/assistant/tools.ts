import { appPageFor } from '@mp/api'
import { DeniedError, type Json, NotFoundError, ValidationError } from '@mp/core'
import type { ToolContext, ToolResult } from '@mp/tools'
import { type Access, atLeast } from '../auth/access.ts'
import { GUARD_RULES, compileRules, matchRule } from '../auth/guard.ts'
import { apiRouteList } from '../admin-mcp.ts'
import type { Services } from '../services.ts'
import { type AssistantApiCaller, blockedRoute, filterBody, routedPath } from './api-calls.ts'
import { ASK_WAIT_DEFAULT_S, ASK_WAIT_MAX_S } from './ask.ts'
import { ASSISTANT_EMPLOYEE_ID, ASSISTANT_RETIRED_ROLE, ASSISTANT_ROLE } from './constants.ts'
import type { DocsIndex } from './docs.ts'
import { pagesFor } from './prompt.ts'
import { ASSISTANT_SOURCE, type AssistantService } from './service.ts'

export interface AssistantToolDeps {
  service: AssistantService
  api: AssistantApiCaller
  docs: DocsIndex
  /** The HTTP app's routes (`app.routes`), read on each listing. */
  routes: () => { method: string; path: string }[]
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

const fail = (error: string, extra: Record<string, Json> = {}): ToolResult => ({ output: { error, ...extra }, isError: true })

/**
 * The dashboard assistant's tools (docs/spec.md#the-dashboard-assistant). Every one acts for the
 * person whose conversation the session is (`meta.assistantFor`), never for whoever the run says
 * asked: the session decides, and only the assistant's sessions have these tools at all.
 */
export function registerAssistantTools(s: Services, d: AssistantToolDeps): void {
  const rules = compileRules(GUARD_RULES)

  /** The person this run works for, and their access now. Anything but an assistant conversation is refused. */
  const personOf = async (ctx: ToolContext): Promise<{ contactId: string; access: Access }> => {
    if (ctx.employeeId !== ASSISTANT_EMPLOYEE_ID) throw new DeniedError('only the dashboard assistant has this tool')
    const session = await s.sessions.get(ctx.sessionId)
    const role = session?.data.meta?.role
    const contactId = session?.data.meta?.assistantFor
    if (
      !session ||
      session.data.employeeId !== ASSISTANT_EMPLOYEE_ID ||
      (role !== ASSISTANT_ROLE && role !== ASSISTANT_RETIRED_ROLE) ||
      typeof contactId !== 'string'
    )
      throw new DeniedError('only a dashboard assistant conversation has this tool')
    const access = await d.service.accessOf(contactId)
    if (!access) throw new DeniedError('the person this conversation is for can no longer sign in')
    return { contactId, access }
  }

  const reg = s.tools.register.bind(s.tools)
  const replace = { replace: true }

  reg(
    {
      name: 'assistant.pages',
      description:
        "Lists the web UI's pages this person can open: path (with :params), title, what it is for, and targets (field and section ids assistant.navigate can highlight). filter narrows by text.",
      parameters: { type: 'object', properties: { filter: { type: 'string' } } },
      effect: 'read',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { filter?: string }, ctx) => {
      const { access } = await personOf(ctx)
      const needle = typeof args.filter === 'string' ? args.filter.toLowerCase() : ''
      const pages = pagesFor(access === 'admin').filter(
        (p) => !needle || `${p.path} ${p.title} ${p.description}`.toLowerCase().includes(needle),
      )
      return { output: { pages: pages as unknown as Json } }
    },
    replace,
  )

  reg(
    {
      name: 'assistant.navigate',
      description:
        'Opens a page of the web UI in the person\'s browser, e.g. { "path": "/settings/limits" } or { "path": "/employees/emp_…", "highlight": "employee-integrations" }. highlight is a target id from assistant.pages: the page scrolls to it and marks it. Docs sections: /docs/<doc>#<anchor>.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, highlight: { type: 'string' } },
        required: ['path'],
      },
      effect: 'idempotent',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { path: string; highlight?: string }, ctx) => {
      const { contactId, access } = await personOf(ctx)
      const path = String(args.path ?? '').trim()
      if (!path.startsWith('/') || path.startsWith('//') || path.length > 300 || /[\s\\<>"']/.test(path))
        return fail('path must be a path of the web UI, like /settings/limits')
      const page = appPageFor(path)
      if (!page) return fail(`no page at ${path}: see assistant.pages`)
      if (page.admin && access !== 'admin') return fail(`${page.title} is for admins; this person is a ${access}`)
      const highlight = typeof args.highlight === 'string' && args.highlight.trim() ? args.highlight.trim() : undefined
      if (highlight && !TARGET_RE.test(highlight)) return fail('highlight must be a target id from assistant.pages')
      ctx.emit('assistant.navigate', {
        contactId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        path,
        ...(highlight ? { highlight } : {}),
      })
      return {
        output: {
          path,
          ...(highlight ? { highlight } : {}),
          page: page.title,
          note: 'Asked their browser to open it (their open tabs with the sidebar follow).',
        },
      }
    },
    replace,
  )

  reg(
    {
      name: 'assistant.docs_search',
      description:
        'Searches the documentation shipped with this deployment (spec, setup guide, employees, integrations). Returns sections with a link (/docs/<doc>#<anchor>) and a snippet.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
      effect: 'read',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { query: string; limit?: number }, ctx) => {
      await personOf(ctx)
      const hits = d.docs.search(String(args.query ?? ''), typeof args.limit === 'number' ? args.limit : 6)
      if (!d.docs.list().length) return fail('no documentation is shipped with this deployment')
      return { output: { hits: hits as unknown as Json, ...(hits.length ? {} : { note: 'nothing matched: try other words' }) } }
    },
    replace,
  )

  reg(
    {
      name: 'assistant.docs_read',
      description:
        'Reads a document, or one section of it with its subsections (anchor, from a search hit\'s link). Long text comes in parts: pass offset to read on. doc: e.g. "spec", "setup", "employee".',
      parameters: {
        type: 'object',
        properties: { doc: { type: 'string' }, anchor: { type: 'string' }, offset: { type: 'integer' } },
        required: ['doc'],
      },
      effect: 'read',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { doc: string; anchor?: string; offset?: number }, ctx) => {
      await personOf(ctx)
      const r = d.docs.read(String(args.doc ?? ''), {
        ...(typeof args.anchor === 'string' && args.anchor ? { anchor: args.anchor.replace(/^#/, '') } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      })
      if (!r)
        return fail(`no such document or section: ${args.doc}${args.anchor ? `#${args.anchor}` : ''}`, {
          docs: d.docs.list().map((x) => x.name),
        })
      return { output: r }
    },
    replace,
  )

  reg(
    {
      name: 'assistant.api_routes',
      description:
        'Lists the HTTP API routes (method, path with :params), the access each needs, and whether this person may call it (allowed) or the assistant may not (blocked). filter narrows to routes whose "METHOD /path" contains it, e.g. "employees" or "PUT /api/me".',
      parameters: { type: 'object', properties: { filter: { type: 'string' } } },
      effect: 'read',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { filter?: string }, ctx) => {
      const { access } = await personOf(ctx)
      const routes = apiRouteList(d.routes(), typeof args.filter === 'string' ? args.filter : undefined, rules).map((r) => {
        const blocked = blockedRoute(r.method, r.path.replace(/:[A-Za-z]+/g, 'x'))
        const allowed =
          r.need === 'viewer' || r.need === 'public'
            ? true
            : r.need === 'member' || r.need === 'admin'
              ? atLeast(access, r.need)
              : atLeast(access, 'member')
        return { ...r, allowed, ...(blocked ? { blocked } : {}) }
      })
      return { output: { access, routes, total: routes.length } }
    },
    replace,
  )

  reg(
    {
      name: 'assistant.api_request',
      description:
        'Calls an HTTP API route as the person, with their access. GET answers at once with { status, body }. POST, PUT, PATCH and DELETE only prepare the change: the person sees your summary with Confirm and Cancel, and it is applied, as them, only when they confirm. path has its :params filled in (e.g. /api/me/notifications); query is added to it; body is sent as JSON. summary (required for changes) says in one line what the change does. filter (GET) keeps only the elements of a JSON list answer (or of its items) whose JSON contains the text, ignoring case, e.g. one tool of a long tool list; filtered says how many matched of how many. A long answer comes as a preview: read the rest with sessions.restore.',
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: { type: 'string' },
          query: { type: 'object' },
          body: {},
          summary: { type: 'string' },
          filter: { type: 'string', description: 'GET: keep only list elements containing this text (case-insensitive).' },
        },
        required: ['method', 'path'],
      },
      effect: 'non_idempotent',
      source: 'stdlib',
      tags: ['assistant'],
    },
    async (args: { method: string; path: string; query?: unknown; body?: unknown; summary?: string; filter?: unknown }, ctx) => {
      const { contactId, access } = await personOf(ctx)
      const method = String(args.method ?? '').toUpperCase()
      if (method !== 'GET' && !WRITE_METHODS.has(method)) return fail('method must be GET, POST, PUT, PATCH or DELETE')
      const query: Record<string, string> = {}
      if (args.query !== undefined && args.query !== null) {
        if (typeof args.query !== 'object' || Array.isArray(args.query)) return fail('query must be an object')
        for (const [k, v] of Object.entries(args.query as Record<string, unknown>)) {
          if (!['string', 'number', 'boolean'].includes(typeof v)) return fail(`query.${k} must be a string, number or boolean`)
          query[k] = String(v)
        }
      }
      const url = d.api.resolve(method, String(args.path ?? ''), query)
      if (typeof url === 'string') return fail(url)
      if (method === 'GET') {
        const res = await d.api.call(contactId, { method, path: url.pathname, query })
        const filter = typeof args.filter === 'string' ? args.filter.trim() : ''
        let out: Record<string, Json> = res as unknown as Record<string, Json>
        if (filter && !res.truncated && res.status < 400) {
          const f = filterBody(res.body, filter)
          out = f.filtered
            ? { ...out, body: f.body, filtered: f.filtered }
            : { ...out, note: 'filter applies to a JSON list answer (or its items); this one is not a list, so it is whole' }
        }
        return { output: out, ...(res.status >= 400 ? { isError: true } : {}) }
      }
      // A change: check the access the route needs now, so the person never gets a card that can only fail.
      const hit = matchRule(rules, method, routedPath(url.pathname) ?? url.pathname)
      const need = hit ? (typeof hit.rule.need === 'function' ? hit.rule.need(hit.params) : hit.rule.need) : 'admin'
      if (need !== 'public' && !atLeast(access, need))
        return fail(`${method} ${url.pathname} needs ${need} access; this person is a ${access}. Say so, and who can do it.`)
      const summary = typeof args.summary === 'string' ? args.summary.replace(/\s+/g, ' ').trim() : ''
      if (summary.length < 3) return fail('summary is required for a change: one line saying what it does')
      let body: Json | undefined
      if (args.body !== undefined) {
        try {
          body = JSON.parse(JSON.stringify(args.body)) as Json
        } catch {
          return fail('body must be JSON')
        }
        if (JSON.stringify(body).length > 100_000) return fail('body is too large')
      }
      const change = await d.service.prepare({
        contactId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        method: method as 'POST' | 'PUT' | 'PATCH' | 'DELETE',
        path: url.pathname,
        ...(Object.keys(query).length ? { query } : {}),
        ...(body !== undefined ? { body } : {}),
        summary: summary.slice(0, 300),
      })
      return {
        output: {
          changeId: change.id,
          status: 'pending',
          note: 'Shown to the person with Confirm and Cancel. Nothing has changed yet: tell them it waits for their confirmation. You will get a message when they decide.',
        },
      }
    },
    replace,
  )

  /** Whether the run works on a message the person sent (not on an employee's reply or another follow-up). */
  const onPersonsMessage = async (ctx: ToolContext): Promise<boolean> => {
    const run = await s.sessions.getRun(ctx.runId)
    const eventId = run?.data.requests?.at(-1)?.eventId ?? run?.data.cause.eventId
    const ev = eventId ? await s.rawEvents.get(eventId) : null
    return ev?.data.source === ASSISTANT_SOURCE && ev.data.type === 'message.posted'
  }

  reg(
    {
      name: 'assistant.ask_employee',
      description: `Asks an AI employee a question for the person: posted as them in their DM with the employee (tagging it, marked as asked via the assistant), exactly as if they wrote it in harness chat. employee: its @handle, name or id. Put everything the employee needs in question. Waits up to wait_seconds (default ${ASK_WAIT_DEFAULT_S}, at most ${ASK_WAIT_MAX_S}) and returns its answer; if it is still working you get status waiting and a link to the thread, and its reply reaches you here later. A follow-up goes in the same thread as your last question to that employee; new_topic starts a new thread, thread_id continues an older one. Only on the person's own request.`,
      parameters: {
        type: 'object',
        properties: {
          employee: { type: 'string' },
          question: { type: 'string' },
          new_topic: { type: 'boolean' },
          thread_id: { type: 'string' },
          wait_seconds: { type: 'integer' },
        },
        required: ['employee', 'question'],
      },
      effect: 'non_idempotent',
      source: 'stdlib',
      tags: ['assistant'],
      // It waits up to ASK_WAIT_MAX_S for the answer: more than the default per-call limit leaves.
      timeoutMs: (ASK_WAIT_MAX_S + 60) * 1000,
    },
    async (args: { employee: string; question: string; new_topic?: boolean; thread_id?: string; wait_seconds?: number }, ctx) => {
      const person = await personOf(ctx)
      if (!(await onPersonsMessage(ctx)))
        return fail(
          "only right after a message from the person: an employee's reply or a change's outcome is not a reason to ask again. Tell the person, and ask only if they want you to.",
        )
      try {
        const out = await d.service.asks.ask(
          person,
          { sessionId: ctx.sessionId, runId: ctx.runId, signal: ctx.signal },
          {
            employee: String(args.employee ?? ''),
            question: String(args.question ?? ''),
            ...(args.new_topic === true ? { newTopic: true } : {}),
            ...(typeof args.thread_id === 'string' && args.thread_id ? { threadId: args.thread_id } : {}),
            ...(typeof args.wait_seconds === 'number' ? { waitSeconds: args.wait_seconds } : {}),
          },
        )
        return { output: out as unknown as Json }
      } catch (err) {
        if (err instanceof DeniedError || err instanceof NotFoundError || err instanceof ValidationError)
          return fail(
            err.message,
            err instanceof NotFoundError ? { hint: 'the employees are listed in your prompt and in employees.list' } : {},
          )
        throw err
      }
    },
    replace,
  )
}
