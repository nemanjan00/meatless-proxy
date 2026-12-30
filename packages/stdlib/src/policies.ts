import { subscriptionScope } from './subscription-presets.ts'
import { errorMessage, globMatch, type Hooks, type Json } from '@mp/core'
import type { ChatEventPayload } from '@mp/chat'
import { beforeDeliver } from '@mp/router'
import { afterModelCall, afterRun, afterToolCall, beforeFinish, beforeModelCall, beforeToolCall } from '@mp/runner'
import type { AssistantContent, Run, RunResult, Session, ToolResultContent } from '@mp/sessions'
import type { Entry } from '@mp/store'
import { worktreesOf } from './kit.ts'
import { finishedResponse, markReplied, responseStart, responseStarter } from './response-times.ts'
import { chatReportOf } from './schedules.ts'
import { authorFor, trailersFor, worktreeFor } from './tools/git.ts'
import type { PolicyConfig, StdlibDeps } from './types.ts'

export const AUTO_COMMIT_MESSAGE = 'Work in progress (auto-commit at end of run)'
/**
 * What the model writes to finish a run that committed code without touching docs: the phrase, then a reason after a
 * colon, any other punctuation ("no docs update needed." live was refused for want of a colon), or the end of the text.
 */
export const NO_DOCS_PHRASE =
  /no (?:other |further |more )?(?:docs?|documentation) updates? (?:is |are )?needed\s*(?:[:.;,!?)\]—–-]|$)/i
/** Paths that count as docs when written with git.write_file or git.edit_file. */
export const DOCS_PATH = /(^|\/)docs\/|\.mdx?$/i

/** What the model ends with when it decides a message needs no answer. */
export const NO_REPLY = 'NO_REPLY'
/**
 * `NO_REPLY`, alone or followed by a reason (`NO_REPLY: just a thanks`), at the start of the final text
 * or as its last line: models often think aloud first ("Nothing needed from me here…\n\nNO_REPLY: …"),
 * and that text must not be posted. "No reply from the vendor yet" is still a reply. A final text whose first
 * line says the employee didn't reply ("I didn't reply in the thread: …") counts too: it's a report on a
 * decision to stay out, and live, the harness posted one in the thread it had decided to stay out of.
 */
export const NO_REPLY_RE =
  /^\s*\[?no[_ -]?reply\]?\s*(?::|\n|$)|(?:^|\n)\s*\[?no[_ -]?reply\]?\s*(?::[^\n]*)?\s*$|^[^\n]*\bI(?:\s+(?:did|will|have|am)\s+not|\s+(?:didn|won|haven)['’]t|['’]m\s+not)\s+(?:repl(?:y|ied|ying)|respond(?:ed|ing)?|answer(?:ed|ing)?|post(?:ed|ing)?)(?:\s+anything)?(?:\s+(?:in|here|there|since|because|as)\b|\s*[:;,.]|\s*$)/i

/**
 * A router context's final text that is its decision log, not an answer: a decision line in the commit
 * format ("slack:C1/… (#vegan, from Ana): … → NO_REPLY (…)", "… → started @x#y") or a bare
 * acknowledgement ("Logged.", "Decision recorded."). Live, both were posted as replies. A router's plain
 * answer to a quick question is still posted, so the person isn't left without one.
 */
export const ROUTER_LOG_RE =
  /\bNO_REPLY\b|(→|->)\s*(started|forwarded|ran|answered|noted|ignored|skipped)\b|^\s*decision (recorded|logged|committed)\b|^\s*(logged|noted|recorded|done|committed)\.?\s*$/i

/** Whether a session's final text shouldn't be posted as a reply because it's its routing decision. */
export function isRouterLog(session: { data: { meta?: Record<string, unknown> } }, output: string | undefined): boolean {
  const role = session.data.meta?.role
  return (role === 'router' || role === 'router-retired') && !!output && ROUTER_LOG_RE.test(output)
}

/** Tools that answer in chat: a run that used one has already replied somewhere. */
export const CHAT_ANSWER_TOOLS = ['chat.post', 'chat.reply', 'chat.invite']
/** Tools that hand the work to another session: that session answers, not this run. */
export const HANDOFF_TOOLS = ['sessions.fork', 'sessions.loop', 'sessions.create', 'sessions.message', 'procedures.run']

/** What the person who asked hears when their run crashed (docs/spec.md#tell-the-person-how-it-ended). */
export const CRASH_NOTICE =
  "Sorry, I hit an internal error and couldn't finish this. The admins have been alerted. Reply here and I'll pick it up again."

/** What the person hears instead when the model declined to go on: retrying as is gets the same answer. */
export const REFUSAL_NOTICE =
  "Sorry, I couldn't finish this: the model's safety filter stopped the request. The admins have been alerted. If it's legitimate work, rephrasing or narrowing the request may get it through."

/** The notice for a crashed run: a model refusal (`refused`) or an internal error. */
export function crashNotice(result: Pick<RunResult, 'refused'>): string {
  return result.refused === true ? REFUSAL_NOTICE : CRASH_NOTICE
}

/**
 * Whether a run the harness ended with an error mid-work (`crashed`) should tell the person who asked through `source`
 * (`chat`, `integration:slack`): it was asked to act on a message from there, and the model never got to say how it
 * ended, so whatever it posted before ("On it…", a partial answer) wasn't the end. Not when it handed the work on.
 */
export function needsCrashNotice(entries: Entry[], result: Pick<RunResult, 'status' | 'crashed'>, source: string): boolean {
  if (result.status !== 'failed' || result.crashed !== true) return false
  const asked = entries.some(
    (e) => e.kind === 'event' && (e.content as any)?.source === source && (e.content as any)?.expectedToAct === true,
  )
  return asked && !results(entries).some((r) => !r.isError && HANDOFF_TOOLS.includes(r.name))
}

/** Bus topic published when an AI-to-AI streak pauses deliveries in a thread. */
export const AI_STREAK_TOPIC = 'limit.ai_streak'

/** The run's own entries: everything on its current path after its base. */
export async function runEntries(deps: Pick<StdlibDeps, 'sessions'>, run: Run): Promise<Entry[]> {
  const history = await deps.sessions.runHistory(run.id)
  const base = run.data.base
  if (!base) return history
  const i = history.findIndex((e) => e.id === base)
  return i < 0 ? history : history.slice(i + 1)
}

/** The last assistant text in a list of entries. */
function lastAssistantText(entries: Entry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (e.kind !== 'assistant') continue
    const t = (e.content as unknown as AssistantContent).text
    if (t) return t
  }
  return undefined
}

/** Tools a router hands work over with, and the verb its decision line uses for each. */
const ROUTER_HANDOFFS: Record<string, string> = {
  'sessions.create': 'started',
  'sessions.fork': 'started',
  'sessions.message': 'forwarded to',
  'procedures.run': 'ran',
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** Tools a router only looks things up with: calling them doesn't make a decision worth recording. */
const ROUTER_LOOKUPS =
  /^(sessions\.(list|get|search|tree|look_up)|chat\.(read|search)|memory\.recall|directory\.(find_\w+|get_\w+|projects_of)|docs\.(read|search|list|backlinks)|subscriptions\.list|schedule\.list|skills\.list|time\.now|mcp\.[\w-]+\.(read_thread|read_channel|lookup_user|get_\w+|list_\w+|search_\w+))$/

const results = (entries: Entry[]) =>
  entries.filter((e) => e.kind === 'tool_result').map((e) => e.content as unknown as ToolResultContent)

const outputOf = (r: ToolResultContent): Record<string, unknown> =>
  r.output && typeof r.output === 'object' && !Array.isArray(r.output) ? (r.output as Record<string, unknown>) : {}

/** Whether the run committed code (a successful `git.commit` that produced a commit). */
export const committedCode = (entries: Entry[]) =>
  results(entries).some((r) => r.name === 'git.commit' && !r.isError && typeof outputOf(r).sha === 'string')

/**
 * Whether the run wrote docs: `docs.write`, `docs.write_chapter`, `git.write_file`/`git.edit_file` on a docs path
 * or markdown file, or a `git.commit` whose files include one (docs edited in an environment, then committed).
 */
export const wroteDocs = (entries: Entry[]) =>
  results(entries).some((r) => {
    if (r.isError) return false
    if (r.name === 'docs.write' || r.name === 'docs.write_chapter') return true
    const o = outputOf(r)
    if (r.name === 'git.write_file' || r.name === 'git.edit_file') return typeof o.path === 'string' && DOCS_PATH.test(o.path)
    if (r.name === 'git.commit') return Array.isArray(o.files) && o.files.some((f) => typeof f === 'string' && DOCS_PATH.test(f))
    return false
  })

/**
 * A message that only says work is starting, not how it went: "On it…", "Looking into it", "Sure, give me a
 * minute", "I'll put a deck together". Checked on the first words of a short message without a link or a report.
 */
const ACK_START =
  /^[\s\W]*(?:(?:ok(?:ay)?|sure|yes|yep|yeah|got it|will do|noted|great|cool|hi|hey|hello)\b[\s,.!:—–-]*)*(?:on it|looking|checking|working on|will do|got it|on my way|give me|one (?:moment|sec|minute)|just a (?:moment|sec|minute)|let me|i'?ll|i will|i'?m (?:on|looking|checking|working|starting|building|putting|pulling|going|digging|preparing|making)|starting|getting (?:started|on)|sure|ok(?:ay)?|noted)\b/i
/** Words of a message that reports something: a link, a result, a failure. */
const REPORTS =
  /https?:\/\/|\bhere(?:'s| is| are)\b|\b(?:done|finished|ready|attached|couldn'?t|could not|can'?t|cannot|failed|unable|error|sorry|found)\b/i

/** Whether a message to a person is only an acknowledgement (see ACK_START). */
export function isAcknowledgement(text: string | undefined): boolean {
  const t = (text ?? '').trim()
  if (t.length <= 3) return true
  if (t.length > 200 || REPORTS.test(t)) return false
  return ACK_START.test(t)
}

/** The text a call that reaches people sent, from its arguments. */
const sentText = (args: Record<string, unknown>): string | undefined => {
  for (const k of ['text', 'message', 'body', 'content', 'markdown', 'comment'])
    if (typeof args[k] === 'string' && args[k]) return args[k] as string
  return undefined
}

/**
 * What reached people in a run's own entries (the successful calls of REACHES_PEOPLE tools): the acknowledgements,
 * and whether anything else did (a message with more than that, a file, a comment). Reactions count as
 * acknowledgements.
 */
export function heardFromRun(entries: Entry[]): { acks: string[]; more: boolean } {
  const calls = new Map<string, { name: string; arguments: string }>()
  for (const e of entries)
    if (e.kind === 'assistant') for (const c of (e.content as unknown as AssistantContent).toolCalls ?? []) calls.set(c.id, c)
  const acks: string[] = []
  let more = false
  for (const e of entries) {
    if (e.kind !== 'tool_result') continue
    const r = e.content as unknown as ToolResultContent
    if (r.isError || !REACHES_PEOPLE.has(r.name)) continue
    if (/(?:^|\.)react$/.test(r.name)) {
      acks.push('(a reaction)')
      continue
    }
    let args: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(calls.get(r.toolCallId)?.arguments ?? '{}')
      if (parsed && typeof parsed === 'object') args = parsed
    } catch {}
    const text = sentText(args)
    const files = /upload_file$/.test(r.name) || (Array.isArray(args.attachments) && args.attachments.length > 0)
    if (!files && isAcknowledgement(text)) acks.push(text ?? '')
    else more = true
  }
  return { acks, more }
}

/** In the block of the "tell the person how it ended" gate, and how the gate knows it already blocked a run. */
export const TELL_OUTCOME_MARK = 'tell the person who asked how it ended'

/**
 * Whether a run should have its final text posted where it was asked: it was
 * started by a chat message it was expected to act on, it finished with text,
 * and it neither answered in chat nor handed the work to another session.
 */
export function needsAutoReply(entries: Entry[], output: string | undefined): boolean {
  // The agent decides: it may conclude that nothing needs saying.
  if (!output?.trim() || NO_REPLY_RE.test(output)) return false
  const asked = entries.some(
    (e) => e.kind === 'event' && (e.content as any)?.source === 'chat' && (e.content as any)?.expectedToAct,
  )
  if (!asked) return false
  return !results(entries).some((r) => !r.isError && (CHAT_ANSWER_TOOLS.includes(r.name) || HANDOFF_TOOLS.includes(r.name)))
}

/**
 * A scheduled task's final answer, posted in its report thread (or as a new thread in its report channel)
 * unless the run already answered in chat or ends with NO_REPLY. The session follows the thread afterwards.
 */
async function postReport(
  deps: StdlibDeps,
  run: Run,
  session: Session,
  output: string | undefined,
  report: { channelId: string; threadId?: string },
): Promise<void> {
  if (!output?.trim() || NO_REPLY_RE.test(output)) return
  const entries = await runEntries(deps, run)
  if (results(entries).some((r) => !r.isError && CHAT_ANSWER_TOOLS.includes(r.name))) return
  const msg = await deps.chat.post({
    channelId: report.channelId,
    ...(report.threadId ? { threadId: report.threadId } : {}),
    author: { kind: 'session', id: session.id },
    text: output,
  })
  const subject = { system: 'mp', id: msg.data.threadId ?? msg.id }
  const subs = await deps.events.subscriptions.forSubject(subject)
  if (!subs.some((x) => x.data.sessionId === session.id))
    await deps.events.subscriptions.subscribe(session.id, subject, {
      primary: !subs.some((x) => x.data.primary),
      ...subscriptionScope('mp'),
    })
}

/**
 * The built-in run policies, on the runner's hook points:
 *
 * - checklist gate (`beforeFinish`): no successful finish while required checklist items are open.
 * - docs maintenance (`beforeFinish`): a run that committed code must write docs, or say "no docs update needed: <reason>".
 * - session document (`beforeFinish`, off by default): the run must update its session document.
 * - commit on stop (`afterRun`): uncommitted worktree changes are committed to the session's branch.
 * - router decisions (`beforeFinish`): an ephemeral run of a router context must commit a one-line decision summary.
 * - answer where asked (`afterRun`): a run started by a chat message that ends with a final answer,
 *   without replying or handing the work off, has that answer posted in the thread it was asked in.
 *   The session is subscribed to the thread, so follow-ups come back to it.
 * - tool gates (`beforeToolCall`): `git.push` to a protected branch is denied before it reaches git.
 *   Allow and deny lists are enforced by the runner itself, so there is no duplicate check here.
 *
 * Returns a function that removes them all.
 */
/** SQL errors for a column or table that isn't there: Postgres, MySQL and SQLite wordings. */
const MISSING_COLUMN = /column "?[\w.]+"? (?:of relation "?\w+"? )?does not exist|unknown column '?[\w.]+'?|no such column:/i
const MISSING_TABLE = /relation "?[\w.]+"? does not exist|table '?[\w.]+'? doesn't exist|no such table:/i

/**
 * The note for a server's SQL tool that failed on a column or table that isn't there, or undefined. Live, guessed
 * column names (updated_at, created_at on tables without them) were the most common failed call, several a day.
 */
export function sqlSchemaHint(error: string): string | undefined {
  if (MISSING_COLUMN.test(error))
    return "[harness note] Look the table's columns up instead of guessing them: select column_name, data_type from information_schema.columns where table_name = '<table>' (one query, then use those names)."
  if (MISSING_TABLE.test(error))
    return "[harness note] Look the tables up instead of guessing them: select table_schema, table_name from information_schema.tables where table_name ilike '%<part>%'."
  return undefined
}

/** The note for the `n`th miss of the same kind on the same tool in a run (n ≥ 2): the count, and to stop guessing. */
export function sqlSchemaRepeat(first: string, n: number): string {
  const what = first.includes('information_schema.tables') ? 'table' : 'column'
  return `[harness note] ${n} guessed ${what} names on this database in this run that aren't there. Stop guessing: run the information_schema query from the first note (information_schema.${what}s) now, and use only the names it returns.`
}

export function registerPolicies(hooks: Hooks, deps: StdlibDeps, config: PolicyConfig = {}): () => void {
  const offs: (() => void)[] = []
  const { sessions } = deps

  // Progress updates: live, a person sent three messages during seven minutes and 40 tool calls of work for
  // them, and heard nothing until the end. After `progressEvery` tool calls without one that reaches people,
  // the next tool result carries a note asking for a one-line update in the thread.
  // Not in a scheduled run nobody has written into since it fired (live, a daily brief was told to post progress
  // to a person who wasn't waiting), and not more often than every PROGRESS_MIN_MS (live, a note came 30 s after
  // the person was told "looking").
  const every = config.progressEvery ?? PROGRESS_EVERY
  const minMs = config.progressMinMs ?? PROGRESS_MIN_MS
  if (every > 0) {
    const quiet = new Map<string, { n: number; since: number; noted: number }>()
    const scheduled = new Map<string, boolean>()
    const unattended = async (run: { id: string; data: { cause?: { eventId?: string }; requests?: unknown[] } }) => {
      if (run.data.requests?.length) return false
      const eventId = run.data.cause?.eventId
      if (!eventId) return false
      if (!scheduled.has(run.id)) {
        if (scheduled.size > 10_000) scheduled.delete(scheduled.keys().next().value!)
        scheduled.set(run.id, (await deps.events.get(eventId))?.data.source === 'schedule')
      }
      return scheduled.get(run.id)!
    }
    offs.push(
      hooks.onTransform(afterToolCall, async (p) => {
        const { run, session, tool } = p
        if (session.data?.meta?.role === 'router' || run.data?.mode === 'ephemeral' || !run.data?.requesterId) return p
        const now = deps.clock.now()
        if (REACHES_PEOPLE.has(tool.name) && !p.result.isError) {
          quiet.set(run.id, { n: 0, since: now, noted: 0 })
          return p
        }
        // A call from code (code mode) counts as part of its code.run, and its output goes to code, not the model.
        if (p.nestedIn) return p
        const q = quiet.get(run.id) ?? { n: 0, since: Date.parse(run.createdAt) || now, noted: 0 }
        q.n++
        quiet.set(run.id, q)
        if (quiet.size > 10_000) quiet.delete(quiet.keys().next().value!)
        if (q.n - q.noted < every || now - q.since < minMs) return p
        if (await unattended(run)) return p
        q.noted = q.n
        const n = q.n
        const note = `[harness note] ${n} tool calls since you last told the person who asked anything. If the work isn't done, post a one-line progress update in their thread now (chat.reply, or the Slack reply tool): what you found so far and what's next. Answer anything they wrote meanwhile.`
        const out = p.result.output
        const output: Json =
          typeof out === 'string'
            ? `${out}\n\n${note}`
            : out && typeof out === 'object' && !Array.isArray(out)
              ? { ...out, harnessNote: note }
              : { result: out ?? null, harnessNote: note }
        return { ...p, result: { ...p.result, output } }
      }),
    )
  }

  if (config.checklistGate !== false)
    offs.push(
      hooks.on(beforeFinish, async ({ session, status }) => {
        if (status !== 'completed') return undefined
        const st = await deps.checklists.status(session.id)
        if (st.complete) return undefined
        const list = st.missing
          .map((i) => {
            const why = !i.checked
              ? 'not checked'
              : i.review === 'requested'
                ? 'waiting for review'
                : i.review === 'failed'
                  ? 'review failed'
                  : 'needs review'
            return `${i.id} "${i.text}" (${why})`
          })
          .join('; ')
        return {
          block: `required checklist items are not done: ${list}. Check each with checklist.check and the tool call ids that show it (request a review where needed), or report plainly that the work is not finished.`,
        }
      }),
    )

  if (config.docsMaintenance !== false)
    offs.push(
      hooks.on(beforeFinish, async ({ run, status, output }) => {
        if (status !== 'completed') return undefined
        const entries = await runEntries(deps, run)
        if (!committedCode(entries) || wroteDocs(entries)) return undefined
        const last = output ?? lastAssistantText(entries) ?? ''
        if (NO_DOCS_PHRASE.test(last)) return undefined
        return {
          block:
            'this run committed code but updated no docs. Update the project docs (docs.write_chapter, or docs/ or *.md files in the checkout, then commit), or say "no docs update needed: <reason>" in your final message.',
        }
      }),
    )

  // Tell the person how it ended: live, an employee answered "On it…", worked ten steps, then ended failed with the
  // output "placeholder", and the person never heard that it failed. A run a person asked for that ends, failed or
  // done, while they heard nothing but an acknowledgement, is blocked once to tell them.
  if (config.tellOutcome !== false)
    offs.push(
      hooks.on(beforeFinish, async ({ run, session, status, output }) => {
        const role = session.data.meta?.role
        if (role === 'router' || role === 'router-retired' || run.data.mode === 'ephemeral') return undefined
        if (!run.data.cause?.eventId) return undefined
        const entries = await runEntries(deps, run)
        // Once per run.
        const told = entries.some(
          (e) =>
            e.kind === 'user' &&
            e.meta.policy === true &&
            String((e.content as { text?: unknown }).text ?? '').includes(TELL_OUTCOME_MARK),
        )
        if (told) return undefined
        if (results(entries).some((r) => !r.isError && HANDOFF_TOOLS.includes(r.name))) return undefined
        const heard = heardFromRun(entries)
        if (heard.more) return undefined
        const texts = heard.acks.filter((a) => a !== '(a reaction)')
        if (status === 'completed') {
          // Staying out after at most a reaction is a decision; a done run's answer is posted for it when it said nothing itself.
          if (output && NO_REPLY_RE.test(output) && !texts.length) return undefined
          if (!texts.length && output?.trim() && !NO_REPLY_RE.test(output)) return undefined
        }
        // Only a person's request: not another employee's, a local agent's or a schedule's.
        if (!(await responseStart(deps, run).catch(() => null))) return undefined
        const said = texts.length ? `only "${oneLine(texts[0]!, 80)}"` : heard.acks.length ? 'only a reaction' : 'nothing'
        return {
          block: `this run is ending${status === 'failed' ? ' as failed' : ''}, and the person who asked has heard ${said} from you since their request${status === 'failed' ? " (a failed run's output is not posted to them)" : ''}. Before you finish, ${TELL_OUTCOME_MARK}, in their thread (chat.reply, or the Slack reply tool): what you did, what didn't work and why, and what they can do next. Then finish.`,
        }
      }),
    )

  if (config.sessionDocument === true)
    offs.push(
      hooks.on(beforeFinish, async ({ run, session, status }) => {
        if (status !== 'completed') return undefined
        const entries = await runEntries(deps, run)
        const updated = results(entries).some((r) => {
          const o = outputOf(r)
          return (
            r.name === 'sessions.save_metadata' &&
            !r.isError &&
            o.sessionId === session.id &&
            Array.isArray(o.updated) &&
            o.updated.includes('document')
          )
        })
        return updated
          ? undefined
          : {
              block:
                'update your session document first (sessions.save_metadata with document): purpose, what was done, decisions, and anything left open.',
            }
      }),
    )

  if (config.routerDecisions !== false)
    offs.push(
      // A router run that handed the work over is done: the harness records the decision and ends the run, where
      // the model made two more calls (sessions.commit, then a final text nobody reads).
      hooks.onTransform(afterToolCall, async (p) => {
        const { run, session, tool, result } = p
        if (session.data?.meta?.role !== 'router' || run.data?.mode !== 'ephemeral' || result.isError) return p
        const verb = ROUTER_HANDOFFS[tool.name]
        // A handoff that waits (e.g. for children's results) isn't the end of the run.
        if (!verb || run.data.commitSummary || result.control?.some((c) => c.type === 'suspend')) return p
        const o = (result.output ?? {}) as Record<string, unknown>
        const to = (o.to ?? {}) as Record<string, unknown>
        const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined)
        const handle = (await deps.directory.employees.get(session.data.employeeId))?.key
        const slug = str(o.slug)
        const sessionId = str(o.sessionId) ?? str(to.sessionId)
        // As the router's own lines read: `→ started @meatless#pay-9-refunds (ses_…)`, `→ ran procedure X (ses_…)`.
        const target = [
          str(o.procedure) ? `procedure ${o.procedure}` : slug && handle ? `@${handle}#${slug}` : (str(to.tag) ?? slug),
          sessionId ? `(${sessionId})` : undefined,
        ].filter(Boolean)
        const event = run.data.cause.eventId ? await deps.events.get(run.data.cause.eventId) : null
        const what = event
          ? oneLine(String(event.data.text ?? `${event.data.source} ${event.data.type} ${event.data.subjectKey ?? ''}`), 140)
          : oneLine(run.data.cause.note ?? 'request', 140)
        const summary = `${what} → ${verb}${target.length ? ` ${target.join(' ')}` : ''}`
        return {
          ...p,
          result: {
            ...result,
            control: [
              ...(result.control ?? []),
              { type: 'commit' as const, summary },
              { type: 'end' as const, status: 'completed' as const, output: NO_REPLY },
            ],
          },
        }
      }),
    )
  if (config.routerDecisions !== false)
    offs.push(
      hooks.on(beforeFinish, async ({ run, session, status, output }) => {
        if (status !== 'completed' || session.data.meta?.role !== 'router' || run.data.mode !== 'ephemeral') return undefined
        // The run as it is now: a handoff's commit (above) lands on it after the runner read it.
        if (run.data.commitSummary || (await deps.sessions.getRun(run.id))?.data.commitSummary) return undefined
        // A watched channel's message the router stays out of leaves nothing to record.
        if (run.data.cause.note === 'watch' && output && /\bNO_REPLY\b/.test(output)) return undefined
        // Nor does an event that isn't a message (a merge request, an issue update) it found nothing to do for,
        // having only looked things up. Live, a router committed a line for every ignored event: a second model
        // call each, and a history that grew all day. Asked in a message, staying out is still recorded.
        if (output && NO_REPLY_RE.test(output) && run.data.cause.eventId) {
          const event = await deps.events.get(run.data.cause.eventId)
          const acted = results(await runEntries(deps, run)).some((r) => !r.isError && !ROUTER_LOOKUPS.test(r.name))
          if (event && !event.data.type.startsWith('message.') && !acted) return undefined
          // Asked in a message and staying out: the harness records that line itself, where the model made two more
          // calls (sessions.commit, then its final text again).
          const what = event
            ? oneLine(String(event.data.text ?? `${event.data.source} ${event.data.type} ${event.data.subjectKey ?? ''}`), 140)
            : 'request'
          const why = oneLine(output.replace(/^[\s\S]*?\bNO[_ -]?REPLY\b\]?:?\s*/i, ''), 140)
          await deps.sessions.updateRun(run.id, { commit: true, commitSummary: `${what} → NO_REPLY${why ? ` (${why})` : ''}` })
          return undefined
        }
        return {
          block:
            'you are a router context: record your decision before finishing. Call sessions.commit with a one-line summary: the subject, who asked, what it is about, and what you decided (answered directly / forwarded to @employee#slug / started @employee#slug (ses_…) / ran procedure X). That line is all you keep of this run.',
        }
      }),
    )

  if (config.answerWhereAsked !== false)
    offs.push(
      hooks.on(afterRun, async ({ run, session, result }) => {
        // A run that crashed mid-work tells the person instead (CRASH_NOTICE); a router's crash doesn't (it reads
        // messages nobody addressed to it).
        const crashed = result.status === 'failed' && result.crashed === true && session.data.meta?.role !== 'router'
        if (result.status !== 'completed' && !crashed) return undefined
        // A router's decision log isn't an answer (a plain answer to a quick question still is).
        if (isRouterLog(session, result.output)) return undefined
        const eventId = run.data.cause.eventId
        if (!eventId) return undefined
        try {
          const event = await deps.events.get(eventId)
          // A scheduled task's run reports where the task says (docs/spec.md#scheduled-tasks).
          const report = crashed ? null : await chatReportOf(deps, run)
          if (report) {
            await postReport(deps, run, session, result.output, report)
            return undefined
          }
          const payload = event?.data.payload as ChatEventPayload | undefined
          if (event?.data.source !== 'chat' || !payload?.channelId || !payload.messageId) return undefined
          const entries = await runEntries(deps, run)
          if (crashed ? !needsCrashNotice(entries, result, 'chat') : !needsAutoReply(entries, result.output)) return undefined
          const threadId = payload.threadId ?? payload.messageId
          await deps.chat.post({
            channelId: payload.channelId,
            threadId,
            author: { kind: 'session', id: session.id },
            text: crashed ? crashNotice(result) : result.output!,
          })
          if (!crashed) await markReplied(deps, run.id)
          // A router context never holds conversations: a follow-up comes back through its trigger,
          // and it decides again (answer, forward, or start a session).
          if (session.data.meta?.role === 'router') return undefined
          const subject = { system: 'mp', id: threadId }
          const subs = await deps.events.subscriptions.forSubject(subject)
          if (!subs.some((x) => x.data.sessionId === session.id))
            await deps.events.subscriptions.subscribe(session.id, subject, {
              primary: !subs.some((x) => x.data.primary),
              ...subscriptionScope('mp'),
            })
        } catch (err) {
          deps.logger.warn('answer where asked: could not post the reply', { runId: run.id, err: errorMessage(err) })
        }
        return undefined
      }),
    )

  // Response times (docs/spec.md#response-times): a run a person's message started keeps when it started working
  // for them, when the first reply reached them (a tool in REACHES_PEOPLE, or its answer posted for it), and how it
  // ended. The end is recorded after every other afterRun handler, so an answer posted for the run counts.
  if (config.responseTimes !== false) {
    const start = responseStarter(deps)
    offs.push(
      hooks.on(
        beforeModelCall,
        async ({ run }) => {
          await start(run)
          return undefined
        },
        { order: -10 },
      ),
      hooks.onTransform(afterToolCall, async (p) => {
        if (REACHES_PEOPLE.has(p.tool.name) && !p.result.isError && p.run?.id) await markReplied(deps, p.run.id)
        return p
      }),
      hooks.on(
        afterRun,
        async ({ run, session, result }) => {
          try {
            const fresh = (await sessions.getRun(run.id)) ?? run
            const r = fresh.data.response
            if (!r || r.outcome) return undefined
            const entries = await runEntries(deps, fresh)
            const output = result.output
            const outcome = results(entries).some((x) => !x.isError && HANDOFF_TOOLS.includes(x.name))
              ? 'handed_off'
              : result.status === 'completed' && output && (NO_REPLY_RE.test(output) || isRouterLog(session, output))
                ? 'declined'
                : 'unanswered'
            const ended = Date.parse(fresh.data.endedAt ?? '') || deps.clock.now()
            await sessions.updateRun(run.id, { response: finishedResponse(r, ended, outcome) })
          } catch (err) {
            deps.logger.warn('response times: could not record the end', { runId: run.id, err: errorMessage(err) })
          }
          return undefined
        },
        { order: 100 },
      ),
    )
  }

  if (config.commitOnStop !== false && deps.git) {
    const git = deps.git
    offs.push(
      hooks.on(afterRun, async ({ run, session }) => {
        const fresh = (await sessions.get(session.id)) ?? session
        for (const w of worktreesOf(fresh)) {
          try {
            const st = await git.status(w.path)
            if (st.clean) continue
            const sha = await git.commitAll(w.path, {
              message: AUTO_COMMIT_MESSAGE,
              author: await authorFor(deps, run.data.employeeId),
              trailers: trailersFor(session.id, run.data.requesterId),
            })
            deps.logger.info('auto-committed worktree at end of run', { runId: run.id, sessionId: session.id, path: w.path, sha })
          } catch (err) {
            deps.logger.warn('auto-commit failed', { runId: run.id, sessionId: session.id, path: w.path, err: errorMessage(err) })
          }
        }
        return undefined
      }),
    )
  }

  // SQL schema hints: a server's tool that failed on a column or table that isn't there gets a note to look the
  // schema up, per run, tool and kind: each tool is its own database (live, guessed column names were the most
  // common failed call, and a run that guessed in four databases got the note on the first only). Each miss after
  // the first gets a shorter one with the count: live, a run got the note once and guessed two more columns.
  if (config.sqlSchemaHints !== false) {
    const hinted = new Map<string, number>()
    offs.push(
      hooks.onTransform(afterToolCall, async (p) => {
        if (!p.result.isError || !p.tool.name.startsWith('mcp.')) return p
        const out = p.result.output
        let note = sqlSchemaHint(typeof out === 'string' ? out : JSON.stringify(out ?? ''))
        if (!note) return p
        const key = `${p.run.id} ${p.tool.name} ${note.slice(0, 40)}`
        const n = (hinted.get(key) ?? 0) + 1
        hinted.set(key, n)
        if (hinted.size > 10_000) hinted.delete(hinted.keys().next().value!)
        if (n > 1) note = sqlSchemaRepeat(note, n)
        const output: Json =
          typeof out === 'string'
            ? `${out}\n\n${note}`
            : out && typeof out === 'object' && !Array.isArray(out)
              ? { ...out, harnessNote: note }
              : { result: out ?? null, harnessNote: note }
        return { ...p, result: { ...p.result, output } }
      }),
    )
  }

  // Tool gates: defense in depth before the git layer's own check.
  offs.push(
    hooks.on(beforeToolCall, async ({ tool, args, session }) => {
      if (tool.name !== 'git.push') return undefined
      const a = (args ?? {}) as { branch?: unknown; repo?: unknown }
      let branch = typeof a.branch === 'string' && a.branch ? a.branch : undefined
      if (!branch) {
        try {
          const fresh = (await sessions.get(session.id)) ?? session
          branch = worktreeFor(fresh, typeof a.repo === 'string' ? a.repo : undefined).branch
        } catch {
          return undefined // no checkout: the tool reports that itself
        }
      }
      const name = branch.replace(/^refs\/heads\//, '')
      if (deps.config.pushPolicy.protected.some((p) => globMatch(p, name)))
        return {
          deny: `pushing to ${name} is not allowed: it is a protected branch. Push your own branch and open a pull request.`,
        }
      return undefined
    }),
  )

  return () => {
    for (const off of offs) off()
  }
}

/**
 * Budgets: before each model call, pause the run when a token or cost budget
 * that applies is used up; after each call, record its usage.
 */
export function registerUsagePolicies(hooks: Hooks, deps: StdlibDeps): () => void {
  const ctxOf = (run: Run, session: Session) => ({
    employeeId: run.data.employeeId,
    sessionId: session.id,
    rootSessionId: run.data.rootSessionId,
    runId: run.id,
    ...(run.data.requesterId ? { requesterId: run.data.requesterId } : {}),
    ...(session.data.template ? { templateId: session.data.template.id } : {}),
    ...(typeof session.data.meta?.procedureId === 'string' ? { procedureId: session.data.meta.procedureId } : {}),
  })
  const offs = [
    hooks.on(beforeModelCall, async ({ run, session }) => {
      const check = await deps.usage.checkBudget(ctxOf(run, session))
      return check.ok ? undefined : { pause: check.reason }
    }),
    hooks.on(afterModelCall, async ({ run, session, response, model }) => {
      const u = response.usage
      const c = ctxOf(run, session)
      await deps.usage.record({
        runId: c.runId,
        sessionId: c.sessionId,
        rootSessionId: c.rootSessionId,
        employeeId: c.employeeId,
        ...(run.data.requesterId ? { requesterId: run.data.requesterId } : {}),
        ...(c.templateId ? { templateId: c.templateId } : {}),
        ...(c.procedureId ? { procedureId: c.procedureId } : {}),
        model,
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        ...(u.cachedTokens !== undefined ? { cachedTokens: u.cachedTokens } : {}),
        ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
        totalTokens: u.totalTokens,
      })
      return undefined
    }),
  ]
  return () => {
    for (const off of offs) off()
  }
}

/**
 * Router policies. AI-to-AI streak: deliveries of a harness chat message are
 * paused (the run is created paused) once more than `maxAiStreak` messages in
 * a row in its thread were written by sessions or AI contacts (employees'
 * or local agents'), with no person posting in between. `maxAiStreak` comes from the config, else from the
 * limits of the receiving employee, else 20.
 */
export function registerRouterPolicies(hooks: Hooks, deps: StdlibDeps, config: PolicyConfig = {}): () => void {
  const isAi = new Map<string, boolean>()
  const aiContact = async (id: string) => {
    // AI employees' contacts and local agents connected over MCP both count as AI.
    if (!isAi.has(id)) {
      const kind = (await deps.directory.contacts.get(id))?.data.kind
      isAi.set(id, kind === 'ai' || kind === 'agent')
    }
    return isAi.get(id)!
  }
  return hooks.on(beforeDeliver, async ({ event, delivery }) => {
    if (event.data.source !== 'chat') return undefined
    const p = event.data.payload as unknown as ChatEventPayload | undefined
    if (!p?.messageId || !p.author) return undefined
    if (p.author.kind === 'contact' && !(await aiContact(p.author.id))) return undefined
    let max = config.maxAiStreak
    if (max === undefined) {
      const target = await deps.sessions.get(delivery.sessionId)
      const eff = target ? await deps.usage.limits.effective({ employeeId: target.data.employeeId }) : null
      max = eff?.maxAiStreak ?? 20
    }
    const thread = await deps.chat.thread(p.threadId ?? p.messageId)
    let end = thread.findIndex((m) => m.id === p.messageId)
    if (end < 0) end = thread.length - 1
    let streak = 0
    for (let i = end; i >= 0; i--) {
      const a = thread[i]!.data.author
      if (a.kind === 'contact' && !(await aiContact(a.id))) break
      streak++
    }
    if (streak <= max) return undefined
    deps.bus?.publish(AI_STREAK_TOPIC, { threadId: thread[0]!.id, streak, max, sessionId: delivery.sessionId, eventId: event.id })
    return {
      pause: `${streak} messages between AI employees in thread ${thread[0]!.id} without a person (limit ${max}). Paused until a person resumes it.`,
    }
  })
}

/** A router context shows its model at least this many of its latest decision lines. */
export const ROUTER_LOG_KEEP = 40
/** Older decision lines are dropped this many at a time, so the prompt's start stays the same (and cached) in between. */
export const ROUTER_LOG_CHUNK = 40

/**
 * What a router context's model is shown of its history: every entry, but of the decision lines its runs
 * committed (`commitSummary`) only the latest ROUTER_LOG_KEEP to ROUTER_LOG_KEEP + ROUTER_LOG_CHUNK - 1. Live,
 * a day of requests added some 250 lines, a third more prompt on every routing call, while routing needs the
 * recent ones (a follow-up to something routed a while ago comes through its thread's subscription). The
 * oldest go in whole chunks, so the cached prefix breaks once per chunk, not on every request.
 */
export function routerLogView<E extends { kind: string; meta: Record<string, unknown> }>(history: E[]): E[] {
  const isLine = (e: E) => e.kind === 'summary' && e.meta.op === 'commitSummary'
  const lines = history.filter(isLine).length
  const drop = Math.max(0, Math.floor((lines - ROUTER_LOG_KEEP) / ROUTER_LOG_CHUNK) * ROUTER_LOG_CHUNK)
  if (!drop) return history
  let dropped = 0
  return history.filter((e) => !(isLine(e) && dropped++ < drop))
}

/** Tool calls between progress reminders (see registerPolicies). */
export const PROGRESS_EVERY = 12
/** The least time since the person last heard anything before a progress note. */
export const PROGRESS_MIN_MS = 2 * 60_000

/** Tools whose call reaches the people a run works for: a reply, a post, a comment, a reaction. */
export const REACHES_PEOPLE: ReadonlySet<string> = new Set([
  'chat.reply',
  'chat.post',
  'chat.react',
  'mcp.slack.reply',
  'mcp.slack.post_message',
  'mcp.slack.post_blocks',
  'mcp.slack.react',
  'mcp.slack.ask',
  'mcp.slack.update_message',
  'mcp.slack.upload_file',
  'mcp.telegram.send_message',
  'mcp.telegram.reply',
  'mcp.telegram.react',
  'mcp.telegram.edit_message',
  'mcp.telegram.upload_file',
  'mcp.whatsapp.send_message',
  'mcp.whatsapp.reply',
  'mcp.whatsapp.react',
  'mcp.whatsapp.send_template',
  'mcp.whatsapp.upload_file',
  'mcp.linear.comment',
  'mcp.gitlab.comment_merge_request',
  'mcp.gitlab.reply_discussion',
  'mcp.github.comment_pull_request',
  'mcp.github.reply_review_comment',
  'mcp.github.comment_issue',
])
