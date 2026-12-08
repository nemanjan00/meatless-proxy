import {
  type ApiEntry,
  type AssistantApi,
  type AssistantChange,
  type AssistantItem,
  type AssistantPageContext,
  type DocContent,
  type LiveTopic,
  type LiveTopics,
  ApiRequestError,
  appPageFor,
} from '@mp/api'
import { EMP } from './data.ts'

/**
 * The dashboard assistant in mock mode: canned replies streamed like the real one (`model.delta` and
 * `entry.appended` on its session's channel), a page it opens when asked where something is
 * (`assistant.navigate` on the person's channel), and a change to confirm when asked to turn
 * something on, and a question to an employee ("ask support …") with its reply. Nothing here calls a model.
 */

type Emit = <T extends LiveTopic>(topic: T, payload: LiveTopics[T]) => void

const SESSION = 'ses_01MOCKASSISTANT00000000000'

/** Where "take me to …" goes, by a word in the message. */
const PLACES: [RegExp, string, string?][] = [
  [/notification/i, '/settings/notifications', 'notifications-desktop'],
  [/limit|budget/i, '/settings/limits', 'settings-limits'],
  [/secret/i, '/settings/secrets', 'settings-secrets'],
  [/trigger/i, '/triggers'],
  [/schedul/i, '/schedules'],
  [/usage|cost|spend/i, '/usage'],
  [/token/i, '/settings/tokens', 'settings-tokens'],
  [/chat/i, '/chat'],
  [/doc/i, '/docs/spec'],
]

const DOCS: DocContent[] = [
  {
    name: 'spec',
    title: 'vegan spec',
    text: '# vegan spec\n\nThe harness runs AI employees who talk to a whole company.\n\n## Harness chat\n\nChannels, DMs and threads, like Slack.\n\n### Tagging\n\n`@employee` asks an employee; `@employee#session-slug` a session.\n\n## The dashboard assistant\n\nA sidebar chat on every page (⌘J) that acts as you, with your access.\n',
  },
  {
    name: 'setup',
    title: 'Setting up vegan',
    text: '# Setting up vegan\n\nSet `MODEL`, `OPENAI_BASE_URL` and `OPENAI_API_KEY`, then start the server.\n',
  },
]

export interface MockAssistantOptions {
  delay: <T>(v: T) => Promise<T>
  emit: Emit
  now: () => number
  me: () => string
  /** Milliseconds between streamed chunks. */
  stepMs?: number
}

export function createMockAssistantApi(o: MockAssistantOptions): AssistantApi {
  let items: AssistantItem[] = []
  let started = false
  let working = false
  let runs = 0
  const changes = new Map<string, AssistantChange>()
  const step = o.stepMs ?? 40
  const iso = () => new Date(o.now()).toISOString()
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  const appended = (runId: string, kind: string, content: unknown) =>
    o.emit('entry.appended', {
      sessionId: SESSION,
      runId,
      entry: { id: `ent_${items.length}`, parent: null, kind, content, hash: '', meta: {}, createdAt: iso() } as ApiEntry,
    })

  /** Streams a reply into the conversation, as the runner would. */
  const answer = async (runId: string, text: string) => {
    for (const chunk of text.match(/.{1,24}(\s|$)/gs) ?? [text]) {
      await wait(step)
      o.emit('model.delta', { runId, sessionId: SESSION, content: chunk })
    }
    items.push({ type: 'message', id: `msg_${items.length}`, role: 'assistant', text, at: iso() })
    appended(runId, 'assistant', { text })
  }

  const respond = async (runId: string, text: string, page?: AssistantPageContext) => {
    working = true
    try {
      await wait(step)
      const place = /take me|where|open|go to|show me/i.test(text) ? PLACES.find(([re]) => re.test(text)) : undefined
      if (place) {
        const [, path, highlight] = place
        items.push({ type: 'navigate', id: `nav_${items.length}`, path, ...(highlight ? { highlight } : {}), at: iso() })
        o.emit('assistant.navigate', { contactId: o.me(), sessionId: SESSION, runId, path, ...(highlight ? { highlight } : {}) })
        appended(runId, 'tool_result', { name: 'assistant.navigate', output: { path } })
        await answer(runId, `I opened [${appPageFor(path)?.title ?? path}](${path}) for you.`)
        return
      }
      if (/^ask\b/i.test(text)) {
        // "ask support …": a question to an employee in your DM with it, and its reply.
        const employee = { id: EMP.support, name: 'Support Bot' }
        const path = `/chat/chn_mockdmsupport/msg_mockask${items.length}`
        const question = text.replace(/^ask\s+(@?[\w-]+\s+)?/i, '') || text
        const askItem: AssistantItem = {
          type: 'ask',
          id: `ask_${items.length}`,
          employee,
          question,
          path,
          status: 'answered',
          at: iso(),
        }
        items.push(askItem)
        appended(runId, 'tool_result', { name: 'assistant.ask_employee', output: { path } })
        const reply = 'Happy to help: the refund went out this morning.'
        items.push({ type: 'employee_reply', id: `rep_${items.length}`, employee, text: reply, path, at: iso() })
        await answer(runId, `Support Bot says the refund went out this morning ([thread](${path})).`)
        return
      }
      const forget = /forget the wiki secret/i.test(text)
      if (forget || /turn on|enable|switch on|mute/i.test(text)) {
        const change: AssistantChange = {
          id: `asc_${changes.size + 1}`,
          ...(forget
            ? {
                method: 'DELETE' as const,
                path: '/api/secrets',
                query: { name: 'WIKI_TOKEN', scopeType: 'global' },
                summary: 'Remove the wiki secret',
              }
            : {
                method: 'PUT' as const,
                path: '/api/me/notifications',
                body: { desktop: true },
                summary: 'Turn on desktop notifications',
              }),
          status: 'pending',
          createdAt: iso(),
        }
        changes.set(change.id, change)
        items.push({ type: 'change', id: change.id, change, at: iso() })
        o.emit('assistant.change', { contactId: o.me(), sessionId: SESSION, change })
        await answer(runId, 'I prepared the change: it waits for your **Confirm** below. Nothing changes until you do.')
        return
      }
      const where = page ? ` You are on ${page.title ?? page.path}.` : ''
      await answer(
        runId,
        `This is the mock assistant: it answers with canned replies.${where} Ask me to *take you to* a page, to *turn on* desktop notifications, or *ask support* something. See [the spec](/docs/spec#the-dashboard-assistant).`,
      )
    } finally {
      working = false
    }
  }

  const decide = async (id: string, status: 'applied' | 'cancelled'): Promise<AssistantChange> => {
    const c = changes.get(id)
    if (!c) throw new ApiRequestError(404, 'not_found', `assistant change ${id} not found`)
    if (c.status !== 'pending') throw new ApiRequestError(409, 'conflict', `this change is already ${c.status}`)
    const done: AssistantChange = {
      ...c,
      status,
      decidedAt: iso(),
      ...(status === 'applied' ? { result: { status: 200, message: 'ok' } } : {}),
    }
    changes.set(id, done)
    items = items.map((i) => (i.type === 'change' && i.change.id === id ? { ...i, change: done } : i))
    o.emit('assistant.change', { contactId: o.me(), sessionId: SESSION, change: done })
    if (status === 'applied') void answer(`run_mock_${++runs}`, 'Done: desktop notifications are on.')
    return o.delay(done)
  }

  return {
    assistantThread: () =>
      o.delay({
        sessionId: started ? SESSION : null,
        items: [...items],
        working,
        ...(working ? { runId: `run_mock_${runs}` } : {}),
      }),
    async assistantSend(body) {
      const text = typeof body?.text === 'string' ? body.text.trim() : ''
      if (!text) throw new ApiRequestError(422, 'validation', 'text is required')
      started = true
      const runId = `run_mock_${++runs}`
      items.push({
        type: 'message',
        id: `usr_${items.length}`,
        role: 'user',
        text,
        at: iso(),
        ...(body.page ? { page: body.page } : {}),
      })
      void respond(runId, text, body.page)
      return o.delay({ sessionId: SESSION, runId, inbox: false })
    },
    async assistantReset() {
      items = []
      started = false
      for (const [id, c] of changes) if (c.status === 'pending') changes.set(id, { ...c, status: 'cancelled' })
      return o.delay({ sessionId: null, items: [], working: false })
    },
    confirmAssistantChange: (id) => decide(id, 'applied'),
    cancelAssistantChange: (id) => decide(id, 'cancelled'),
    listDocs: () => o.delay(DOCS.map((d) => ({ name: d.name, title: d.title }))),
    async getDoc(name) {
      const d = DOCS.find((x) => x.name === name)
      if (!d) throw new ApiRequestError(404, 'not_found', `doc ${name} not found`)
      return o.delay(d)
    },
  }
}
