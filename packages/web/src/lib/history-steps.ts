import type { ApiEntry, AssistantContent, PointerContent, ToolResultContent } from '@mp/api'
import { type ChatPlan, harnessToolName } from '@/lib/chat-messages.ts'

/**
 * A session's history folded for people (the history's friendly view): the employee's tool calls between two
 * messages become one "Worked" step that says what it did in words ("searched Slack ×2, read 2 files, ran
 * code"), its last message before the next request is the answer, and errors say what went wrong. Nothing is
 * dropped: every call and its reasoning stays in its step, to open.
 */

/** A timeline item: an entry and, for an assistant entry, the results of its calls by call id. */
export interface StepItem {
  entry: ApiEntry
  results?: Map<string, ApiEntry>
}

export interface WorkCall {
  call: { id: string; name: string; arguments: string }
  result?: ApiEntry
  /** The assistant entry that made it. */
  entry: ApiEntry
}

export type Segment =
  /** Anything but the employee's own turn: a message that came in, a system note, a summary. */
  | { kind: 'entry'; item: StepItem; at: string }
  /** What the employee said. `answer`: its last words before the next request (or the end). */
  | { kind: 'say'; item: StepItem; at: string; answer: boolean }
  /** A chat message the employee posted (a tool call the history draws as a bubble). */
  | { kind: 'chat'; item: StepItem; callId: string; at: string }
  /** Tool calls and reasoning between two of the above. */
  | { kind: 'work'; id: string; calls: WorkCall[]; reasoning: string[]; entries: ApiEntry[]; at: string; endAt: string }

const resultTime = (c: WorkCall) => c.result?.createdAt ?? c.entry.createdAt

/** Folds a paired history (`pairToolResults`) into segments; `plan` says which calls are chat messages. */
export function segmentHistory(items: StepItem[], plan: Pick<ChatPlan, 'messages'>): Segment[] {
  const out: Segment[] = []
  let work: Extract<Segment, { kind: 'work' }> | null = null
  const open = (e: ApiEntry) => {
    if (!work)
      work = { kind: 'work', id: `work:${e.id}`, calls: [], reasoning: [], entries: [], at: e.createdAt, endAt: e.createdAt }
    if (!work.entries.includes(e)) work.entries.push(e)
    return work
  }
  const flush = () => {
    if (work) out.push(work)
    work = null
  }
  for (const it of items) {
    const e = it.entry
    if (e.kind !== 'assistant') {
      flush()
      out.push({ kind: 'entry', item: it, at: e.createdAt })
      continue
    }
    const c = e.content as unknown as AssistantContent
    if (c.reasoning) open(e).reasoning.push(c.reasoning)
    if (c.text) {
      flush()
      out.push({ kind: 'say', item: it, at: e.createdAt, answer: false })
    }
    for (const call of c.toolCalls ?? []) {
      if (plan.messages.has(call.id)) {
        flush()
        out.push({ kind: 'chat', item: it, callId: call.id, at: it.results?.get(call.id)?.createdAt ?? e.createdAt })
        continue
      }
      const w = open(e)
      const wc: WorkCall = { call, entry: e, ...(it.results?.get(call.id) ? { result: it.results.get(call.id)! } : {}) }
      w.calls.push(wc)
      if (resultTime(wc) > w.endAt) w.endAt = resultTime(wc)
    }
  }
  flush()
  // The answer of each turn: the employee's last words before the next message comes in (or the end). When it
  // answered in chat during the turn, the chat message is the answer and its closing words are only a note.
  let last: Extract<Segment, { kind: 'say' }> | null = null
  let posted = false
  const close = () => {
    if (last && !posted) last.answer = true
    last = null
    posted = false
  }
  for (const s of out) {
    if (s.kind === 'say') last = s
    else if (s.kind === 'chat' && plan.messages.get(s.callId)?.kind !== 'reaction') posted = true
    else if (s.kind === 'entry' && ['event', 'user'].includes(s.item.entry.kind)) close()
  }
  close()
  return out
}

// ── calls in words ──

/** Systems named as they are; other tool namespaces are said in lower case ("checked billing"). */
const NAMED: Record<string, string> = {
  slack: 'Slack',
  linear: 'Linear',
  gitlab: 'GitLab',
  github: 'GitHub',
  stripe: 'Stripe',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  zendesk: 'Zendesk',
  jira: 'Jira',
  sentry: 'Sentry',
  notion: 'Notion',
  google: 'Google',
  gmail: 'Gmail',
}

/** The system a tool belongs to: `mcp.slack.search` → Slack, `billing.list_charges` → billing. */
export function toolSystem(name: string): string {
  const parts = harnessToolName(name).split('.')
  const ns = (parts[0] === 'mcp' && parts.length > 2 ? parts[1] : parts.length > 1 ? parts[0] : '') ?? ''
  return NAMED[ns.toLowerCase()] ?? ns.replace(/[_-]/g, ' ').toLowerCase()
}

/** One call in words, with a key that counts alike calls together and how the count reads. */
export interface CallPhrase {
  key: string
  /** For one call: "read a file", "searched Slack". */
  one: string
  /** For n calls: "read 3 files"; default "<one> ×n". */
  many?: (n: number) => string
  /** What it was about, in a few words (for an error: "Couldn't reach Stripe"). */
  system: string
}

export function callPhrase(raw: string): CallPhrase {
  const name = harnessToolName(raw)
  const n = name.toLowerCase()
  const action = n.split('.').at(-1) ?? n
  const sys = toolSystem(name)
  const plural = (word: string, verb: string) => (k: number) => `${verb} ${k} ${word}s`
  if (n === 'code.run' || /(^|\.)(python|run_code|execute_code)$/.test(n))
    return { key: 'code', one: 'ran code', many: (k) => `ran code ×${k}`, system: 'the code sandbox' }
  if (/^(env\.exec|containers\.(run|exec)|shell\.|sandbox\.)/.test(n))
    return { key: 'command', one: 'ran a command', many: plural('command', 'ran'), system: 'the environment' }
  if (n === 'git.grep') return { key: 'grep', one: 'searched the code', system: 'the code' }
  if (/(^|\.)(read|read_file|get_file|cat|open_file)$/.test(n) && /^(git|files|fs|docs|repo)\b/.test(n.replace(/^mcp\./, '')))
    return {
      key: 'read',
      one: n.startsWith('docs.') ? 'read a doc' : 'read a file',
      many: plural(n.startsWith('docs.') ? 'doc' : 'file', 'read'),
      system: 'the files',
    }
  if (/(^|\.)(write|write_file|edit|edit_file|apply_patch|patch)$/.test(n))
    return { key: 'write', one: 'changed a file', many: plural('file', 'changed'), system: 'the files' }
  if (/^git\.(commit|push|branch)/.test(n))
    return { key: `git:${action}`, one: action === 'push' ? 'pushed a branch' : `made a git ${action}`, system: 'git' }
  if (n === 'sessions.fork' || n === 'sessions.create' || n === 'sessions.start')
    return { key: 'fork', one: 'started a session', many: plural('session', 'started'), system: 'sessions' }
  if (n === 'sessions.loop') return { key: 'loop', one: 'started work in parallel', system: 'sessions' }
  if (n === 'sessions.wait') return { key: 'wait', one: 'waited', system: 'sessions' }
  if (n === 'sessions.search') return { key: 'search:sessions', one: 'searched past work', system: 'past work' }
  if (n.startsWith('sessions.') || n.startsWith('checklist.'))
    return { key: 'sessions', one: 'kept its notes', system: 'its notes' }
  if (n.startsWith('memory.'))
    return {
      key: 'memory',
      one: action === 'recall' || action === 'search' ? 'checked memory' : 'updated memory',
      system: 'memory',
    }
  if (n === 'image.view')
    return { key: 'image', one: 'looked at an image', many: plural('image', 'looked at'), system: 'the image' }
  if (/^(browser|web)\./.test(n))
    return action.includes('search')
      ? { key: 'search:web', one: 'searched the web', system: 'the web' }
      : { key: 'web', one: 'opened a web page', many: plural('web page', 'opened'), system: 'the web' }
  if (n.startsWith('docs.'))
    return { key: `docs:${action}`, one: action.includes('search') ? 'searched the docs' : 'read the docs', system: 'the docs' }
  if (action.includes('search') || action === 'find' || action === 'query')
    return { key: `search:${sys}`, one: `searched ${sys || 'for something'}`, system: sys || 'search' }
  if (/^(get|list|read|fetch|show|view|lookup|look_up|describe|check|status)/.test(action))
    return { key: `look:${sys}`, one: sys ? `checked ${sys}` : `used ${name}`, system: sys || name }
  if (/^(create|update|add|post|send|comment|set|delete|remove|close|open|assign|upload|publish|react|reply|edit)/.test(action))
    return { key: `change:${sys}`, one: sys ? `updated ${sys}` : `used ${name}`, system: sys || name }
  return { key: `use:${name}`, one: `used ${name}`, system: sys || name }
}

/** A step's calls in words, alike ones counted: "searched Slack ×2, read 2 files, ran code". */
export function describeWork(calls: { name: string }[]): string {
  const groups = new Map<string, { p: CallPhrase; n: number }>()
  for (const c of calls) {
    const p = callPhrase(c.name)
    const g = groups.get(p.key)
    if (g) g.n++
    else groups.set(p.key, { p, n: 1 })
  }
  return [...groups.values()].map(({ p, n }) => (n === 1 ? p.one : p.many ? p.many(n) : `${p.one} ×${n}`)).join(', ')
}

// ── errors ──

const NETWORK = /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|timed? ?out|unreachable|unavailable|\b50[234]\b/i

/** The error a result carries, in one line (its `message`, else `error`, else the text's first line). */
export function errorLine(output: unknown, max = 160): string {
  let text = ''
  if (typeof output === 'string') {
    try {
      return errorLine(JSON.parse(output), max)
    } catch {
      text = output
    }
  } else if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>
    const pick = [o.message, o.error, o.hint].find((v) => typeof v === 'string' && v.trim())
    text = typeof pick === 'string' ? pick : JSON.stringify(output)
  } else text = String(output ?? '')
  const line = text.trim().split('\n')[0]!.trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A failed call as a person would say it: "Couldn't reach Stripe", "Something went wrong with Slack". */
export function errorTitle(name: string, output: unknown): string {
  const { system } = callPhrase(name)
  const raw = typeof output === 'string' ? output : JSON.stringify(output ?? '')
  if (NETWORK.test(raw)) return `Couldn't reach ${system}`
  if (/denied|forbidden|not allowed|permission|unauthori[sz]ed|\b40[13]\b/i.test(raw)) return `Wasn't allowed to use ${system}`
  if (/not[ _]found|no such|\b404\b/i.test(raw)) return `Couldn't find it in ${system}`
  return `Something went wrong with ${system}`
}

/** Whether a call's result is an error. */
export const failed = (result?: ApiEntry) =>
  result?.kind === 'tool_result' && (result.content as unknown as ToolResultContent).isError === true

/** A call's output (an offloaded one's preview). */
export function outputOf(result?: ApiEntry): unknown {
  if (!result) return undefined
  if (result.kind === 'pointer') return (result.content as unknown as PointerContent).text
  return (result.content as unknown as ToolResultContent).output
}

// ── files ──

const FILE = /\.[a-z0-9]{1,6}$/i
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const VIDEO = /\.(webm|mp4)$/i
const MAKES = /(write|upload|publish|export|save|render|screenshot|capture|chart|code\.run|run_code|python)/i

/** A file a step made: images and videos are previewed. */
export interface ProducedFile {
  path: string
  image: boolean
  /** A WebM or MP4 (an env.capture's demo): shown as a player. */
  video?: boolean
}

/** Files a step made: a written or uploaded file's path, and the `files` a call's result lists. */
export function producedFiles(calls: WorkCall[]): ProducedFile[] {
  const seen = new Set<string>()
  const out: ProducedFile[] = []
  const add = (p: unknown) => {
    if (typeof p !== 'string' || !p.startsWith('/') || !FILE.test(p) || seen.has(p)) return
    seen.add(p)
    out.push({ path: p, image: IMAGE.test(p), ...(VIDEO.test(p) ? { video: true } : {}) })
  }
  for (const c of calls) {
    if (failed(c.result)) continue
    if (MAKES.test(c.call.name) && !/^code\.run$/i.test(c.call.name)) {
      try {
        const args = JSON.parse(c.call.arguments) as Record<string, unknown>
        add(args.path)
      } catch {
        // not JSON: nothing to read
      }
    }
    const o = outputOf(c.result)
    let obj: unknown = o
    if (typeof o === 'string') {
      try {
        obj = JSON.parse(o)
      } catch {
        obj = null
      }
    }
    if (obj && typeof obj === 'object' && Array.isArray((obj as { files?: unknown }).files))
      for (const f of (obj as { files: unknown[] }).files) add(typeof f === 'string' ? f : (f as { path?: unknown })?.path)
  }
  return out
}

/** A gap between two moments worth a separator in the timeline (30 minutes or more). */
export const GAP_MS = 30 * 60_000

/** How long a gap was, in words: "35 minutes later", "2 hours later", "3 days later". */
export function gapPhrase(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m} minutes later`
  const h = Math.round(m / 60)
  if (h < 24) return h === 1 ? 'An hour later' : `${h} hours later`
  const d = Math.round(h / 24)
  return d === 1 ? 'A day later' : `${d} days later`
}
