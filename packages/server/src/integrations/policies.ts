import { type Clock, errorMessage, type EventBus, type Hooks, type Json, type Logger } from '@mp/core'
import { githubRepoPath } from '@mp/integration-github'
import type { Events, MpEvent, Subject } from '@mp/events'
import { LOCAL_GIT_SYSTEM } from '@mp/git'
import { afterRun, afterToolCall } from '@mp/runner'
import type { AssistantContent, Run, Session, Sessions, ToolResultContent } from '@mp/sessions'
import { crashNotice, markReplied, needsCrashNotice } from '@mp/stdlib'
import type { Entry } from '@mp/store'
import { type ChatPolicy, isSlackDm, objectOf, slackChat, slackDmSubject, telegramChat, whatsappChat } from './chat.ts'
import type { IntegrationInstance } from './instances.ts'
import type { IntegrationSpec } from './specs.ts'
import type { PostedMessage } from '../feedback/index.ts'

/** The chat integrations' policies, by integration name (./chat.ts). */
export const CHAT_POLICIES: Record<string, ChatPolicy> = { slack: slackChat, telegram: telegramChat, whatsapp: whatsappChat }

/** The project path of a GitLab repository URL (ssh or https), or null for anything else (local: repositories). */
export function gitlabProjectPath(url: string): string | null {
  const ssh = /^[\w.-]+@[^:/]+:(.+?)(?:\.git)?\/?$/.exec(url.trim())
  if (ssh) return ssh[1]!
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'ssh:') return null
    return (
      u.pathname
        .replace(/^\/+/, '')
        .replace(/\.git\/?$/, '')
        .replace(/\/+$/, '') || null
    )
  } catch {
    return null
  }
}

/** A router's decision log, not an answer (the stdlib's ROUTER_LOG_RE; this package doesn't depend on it). */
const ROUTER_LOG_RE =
  /\bNO_REPLY\b|(→|->)\s*(started|forwarded|ran|answered|noted|ignored|skipped)\b|^\s*decision (recorded|logged|committed)\b|^\s*(logged|noted|recorded|done|committed)\.?\s*$/i

/** What the model ends with when it decides a message needs no answer (the stdlib's convention). */
const NO_REPLY_RE =
  /^\s*\[?no[_ -]?reply\]?\s*(?::|\n|$)|(?:^|\n)\s*\[?no[_ -]?reply\]?\s*(?::[^\n]*)?\s*$|^[^\n]*\bI(?:\s+(?:did|will|have|am)\s+not|\s+(?:didn|won|haven)['’]t|['’]m\s+not)\s+(?:repl(?:y|ied|ying)|respond(?:ed|ing)?|answer(?:ed|ing)?|post(?:ed|ing)?)(?:\s+anything)?(?:\s+(?:in|here|there|since|because|as)\b|\s*[:;,.]|\s*$)/i
/** Tools that hand the work to another session: that session answers, not this run. */
const HANDOFF_TOOLS = ['sessions.fork', 'sessions.loop', 'sessions.create', 'sessions.message', 'procedures.run']

/**
 * Whether an event closes its subject, so subscriptions to it end: a GitLab
 * merge request or a GitHub pull request merged or closed, a Linear issue removed or moved to a
 * completed or canceled state, a local project's branch merged or deleted
 * (`local-git`). Returns the reason, or null.
 */
export function closingReason(event: Pick<MpEvent['data'], 'source' | 'type' | 'payload' | 'subject'>): string | null {
  if (!event.subject) return null
  const p = (event.payload ?? {}) as { stateType?: unknown }
  if (event.source === 'integration:gitlab') {
    if (event.type === 'merge_request.merged') return 'merge request merged'
    if (event.type === 'merge_request.closed') return 'merge request closed'
  }
  if (event.source === 'integration:github') {
    if (event.type === 'pull_request.merged') return 'pull request merged'
    if (event.type === 'pull_request.closed') return 'pull request closed'
  }
  if (event.source === LOCAL_GIT_SYSTEM) {
    if (event.type === 'branch.merged') return 'branch merged'
    if (event.type === 'branch.deleted') return 'branch deleted'
  }
  if (event.source === 'integration:linear') {
    if (event.type === 'issue.removed') return 'issue removed'
    if (event.type === 'issue.state_changed' && (p.stateType === 'completed' || p.stateType === 'canceled'))
      return `issue ${p.stateType}`
  }
  return null
}

/** The MR subject (`gitlab:<project path>!<iid>`) of a `create_merge_request` result, from its `web_url`. */
export function mergeRequestSubject(output: Json, gitlabBaseUrl?: string): Subject | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null
  const o = output as { iid?: unknown; web_url?: unknown }
  if (typeof o.web_url !== 'string') return null
  let path: string
  try {
    path = decodeURIComponent(new URL(o.web_url).pathname)
  } catch {
    return null
  }
  const m = /^\/*(.+?)\/-\/merge_requests\/(\d+)\/?$/.exec(path)
  if (!m) return null
  let project = m[1]!
  // A self-hosted GitLab under a sub-path (`https://git.example.com/gitlab`): the project path starts after it.
  if (gitlabBaseUrl) {
    try {
      const base = new URL(gitlabBaseUrl).pathname.replace(/^\/+|\/+$/g, '')
      if (base && project.startsWith(`${base}/`)) project = project.slice(base.length + 1)
    } catch {}
  }
  const iid = typeof o.iid === 'number' || typeof o.iid === 'string' ? String(o.iid) : m[2]!
  return { system: 'gitlab', id: `${project}!${iid}` }
}

/** The pull request subject (`github:<owner/repo>#<number>`) of a `create_pull_request` result, from its `web_url`. */
export function pullRequestSubject(output: Json): Subject | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null
  const o = output as { number?: unknown; web_url?: unknown }
  if (typeof o.web_url !== 'string') return null
  let path: string
  try {
    path = decodeURIComponent(new URL(o.web_url).pathname)
  } catch {
    return null
  }
  const m = /^\/*([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(path)
  if (!m) return null
  const number = typeof o.number === 'number' || typeof o.number === 'string' ? String(o.number) : m[2]!
  return { system: 'github', id: `${m[1]}#${number}` }
}

const results = (entries: Entry[]) =>
  entries.filter((e) => e.kind === 'tool_result').map((e) => e.content as unknown as ToolResultContent)

/**
 * Whether a run caused by an external chat event (`source`) should have its
 * final text posted back there: it was expected to act, it ended with text
 * that isn't NO_REPLY, and it neither answered with one of `answerTools` nor
 * handed the work to another session. Mirrors the stdlib's `needsAutoReply`
 * for harness chat.
 */
export function needsExternalReply(entries: Entry[], output: string | undefined, source: string, answerTools: string[]): boolean {
  if (!output?.trim() || NO_REPLY_RE.test(output)) return false
  const asked = entries.some(
    (e) => e.kind === 'event' && (e.content as any)?.source === source && (e.content as any)?.expectedToAct === true,
  )
  if (!asked) return false
  return !results(entries).some((r) => !r.isError && (answerTools.includes(r.name) || HANDOFF_TOOLS.includes(r.name)))
}

/** The run's own entries: everything on its current path after its base. */
async function runEntries(sessions: Sessions, run: Run): Promise<Entry[]> {
  const history = await sessions.runHistory(run.id)
  const base = run.data.base
  if (!base) return history
  const i = history.findIndex((e) => e.id === base)
  return i < 0 ? history : history.slice(i + 1)
}

function lastAssistantText(entries: Entry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (e.kind !== 'assistant') continue
    const t = (e.content as unknown as AssistantContent).text
    if (t) return t
  }
  return undefined
}

/** A router context, current or retired: its runs decide where work goes, they don't answer. */
const isRouter = (session: Session) => {
  const role = session.data.meta?.role
  return role === 'router' || role === 'router-retired'
}

/** Subscribes a session to a subject, unless it already is. Router contexts never hold conversations. */
export async function subscribeOnce(events: Events, session: Session, subject: Subject, primary: boolean) {
  if (session.data.meta?.role === 'router') return false
  const subs = await events.subscriptions.forSubject(subject)
  if (subs.some((s) => s.data.sessionId === session.id)) return false
  await events.subscriptions.subscribe(session.id, subject, { primary: primary || !subs.some((s) => s.data.primary) })
  return true
}

/** How long after it posted a chat DM's (Slack, Telegram) new messages go to the session that last posted there (any time while it works). */
export const DM_FOLLOW_MS = 10 * 60_000

export { isSlackDm, slackDmSubject }

/**
 * A session posted in a DM (`dm`, the whole DM's subject): it follows the DM now, and any other session that did
 * stops. Its subscription is renewed (ended and started again), so its `updatedAt` says when it last posted.
 */
export async function followDm(events: Events, session: Session, dm: Subject | null): Promise<void> {
  if (session.data.meta?.role === 'router' || !dm) return
  await events.subscriptions.endForSubject(dm, `${session.id} posted in the DM`)
  await events.subscriptions.subscribe(session.id, dm, { primary: true })
}

/** A Slack DM (kept for callers of the Slack-only name). */
export const followSlackDm = (events: Events, session: Session, channel: string) =>
  followDm(events, session, isSlackDm(channel) ? slackDmSubject(channel) : null)

/**
 * The whole DM a new top-level direct message belongs to (Slack's `D…` channel, Telegram's private chat), so
 * the session that last posted there can hear it. Null for anything else.
 */
export function dmFollowSubject(event: Pick<MpEvent['data'], 'source' | 'type' | 'payload'>): Subject | null {
  const name = event.source.startsWith('integration:') ? event.source.slice('integration:'.length) : ''
  const chat = CHAT_POLICIES[name]
  return chat ? chat.dmOfEvent(event.type, objectOf(event.payload)) : null
}

export interface IntegrationPolicyDeps {
  hooks: Hooks
  bus: EventBus
  events: Events
  sessions: Sessions
  /** For response times: when the answer posted for a run reached the person. */
  clock?: Clock
  logger: Logger
  /** The instance an employee's calls go through. */
  instanceFor(spec: IntegrationSpec, employeeId: string): Promise<IntegrationInstance>
  specs: Record<string, IntegrationSpec>
  /** Whether an employee reacts 👀 to a chat message that sets it to work (its `ackReaction`, on unless false). */
  acknowledges?(employeeId: string): Promise<boolean>
  /**
   * An employee's message posted in a chat (Slack), so a reaction on it later finds the session, run and thread
   * that wrote it (src/feedback). Errors are logged.
   */
  onPosted?(post: PostedMessage): Promise<void>
}

/** The message a chat tool posted, from its output (Slack's `{ channel, ts, thread_ts }`), or null. */
export function postedMessage(
  system: string,
  output: Record<string, unknown>,
  o: { employeeId: string; sessionId: string; runId?: string; text?: unknown },
): PostedMessage | null {
  const channel = typeof output.channel === 'string' && output.channel ? output.channel : undefined
  const ts = typeof output.ts === 'string' && output.ts ? output.ts : undefined
  if (!channel || !ts) return null
  return {
    system,
    channel,
    ts,
    ...(typeof output.thread_ts === 'string' && output.thread_ts ? { threadTs: output.thread_ts } : {}),
    employeeId: o.employeeId,
    sessionId: o.sessionId,
    ...(o.runId ? { runId: o.runId } : {}),
    ...(typeof o.text === 'string' && o.text ? { text: o.text } : {}),
  }
}

/**
 * The integration policies:
 *
 * - subscription hygiene (bus `event.routed`): a merged or closed MR, a
 *   finished or removed Linear issue, or a merged or deleted local branch,
 *   ends the subscriptions to its subject after the event itself was delivered.
 * - the instant 👀 (bus `event.routed`): a chat message (Slack, Telegram) that
 *   sets the employee to work gets its bot's 👀 reaction at once.
 * - replies go back out (`afterRun`): a run caused by a chat event it was
 *   expected to act on, which ends with a final answer without posting in
 *   the chat, has that answer posted where it was asked with the employee's
 *   bot, and the session is subscribed to the conversation.
 * - following conversations (`afterToolCall`): a session that posts in a chat
 *   follows that conversation, and the DM it is in.
 * - MR subscriptions (`afterToolCall`): a successful
 *   `mcp.gitlab.create_merge_request` subscribes the session to the MR as
 *   its primary subscriber, so pipelines and reviews come back to it, and
 *   `mcp.github.create_pull_request` to the pull request the same way.
 *
 * Returns a function that removes them.
 */
export function registerIntegrationPolicies(deps: IntegrationPolicyDeps): () => void {
  const { events, logger } = deps
  const offs: (() => void)[] = []

  // Always on: local branches (`local-git`) close their subjects without any integration configured.
  offs.push(
    deps.bus.subscribe<{ eventId: string }>('event.routed', async (m) => {
      const event = await events.get(m.payload.eventId)
      if (!event?.data.subject) return
      const reason = closingReason(event.data)
      if (!reason) return
      try {
        const n = await events.subscriptions.endForSubject(event.data.subject, reason)
        if (n) logger.info('subscriptions ended', { subject: event.data.subjectKey, reason, count: n })
      } catch (err) {
        logger.warn('could not end subscriptions', { subject: event.data.subjectKey, err: errorMessage(err) })
      }
    }),
  )

  // The chat integrations (Slack, Telegram): what differs between them is in their `ChatPolicy` (./chat.ts).
  const chats = Object.values(deps.specs).filter((spec) => !!spec.chat)
  const chatOf = (source: string) => chats.find((spec) => source === `integration:${spec.name}`)

  if (chats.length)
    offs.push(
      // An instant "on it": as soon as a chat message sets someone to work (a run started or woken), or
      // reaches a run already at work that should act on it, the employee's bot reacts 👀 to it, without
      // waiting for a model call. Live, a model asked to react to a message that came in during its work
      // didn't have that message's id, and reacted to its own reply instead.
      deps.bus.subscribe<{
        eventId: string
        deliveries?: { outcome?: string; runId?: string; reason?: string; expectedToAct?: boolean }[]
      }>('event.routed', async (m) => {
        // A watched channel's message only has the router decide whether to join in: no "on it" for that.
        const working = (m.payload.deliveries ?? []).some(
          (d) =>
            (d.outcome === 'run' || d.outcome === 'woke' || (d.outcome === 'inbox' && d.expectedToAct === true)) &&
            d.reason !== 'watch',
        )
        if (!working) return
        let name = 'chat'
        try {
          const event = await events.get(m.payload.eventId)
          const spec = event ? chatOf(event.data.source) : undefined
          if (!event || !spec?.chat || !event.data.employeeId) return
          name = spec.name
          if (!/^message\./.test(event.data.type)) return
          if (deps.acknowledges && !(await deps.acknowledges(event.data.employeeId))) return
          const call = spec.chat.ack(objectOf(event.data.payload))
          if (!call) return
          const instance = await deps.instanceFor(spec, event.data.employeeId)
          if (!instance.hasToken) return
          const r = await instance.callTool(call.tool, call.args)
          if (r.isError) logger.debug(`${name}: could not react to acknowledge`, { eventId: event.id, output: r.output })
        } catch (err) {
          logger.debug(`${name}: could not react to acknowledge`, { eventId: m.payload.eventId, err: errorMessage(err) })
        }
      }),
    )
  if (chats.length)
    offs.push(
      // Answers go back where they were asked: a run caused by a chat message it was expected to act on, which
      // ends with a final answer without posting itself, has that answer posted there with the employee's bot.
      // A run that crashed mid-work tells the person instead (CRASH_NOTICE): live, nobody heard until they asked again.
      deps.hooks.on(afterRun, async ({ run, session, result }) => {
        const crashed = result.status === 'failed' && result.crashed === true
        if (result.status !== 'completed' && !crashed) return undefined
        const eventId = run.data.cause.eventId
        if (!eventId) return undefined
        let name = 'chat'
        try {
          const event = await events.get(eventId)
          const spec = event ? chatOf(event.data.source) : undefined
          const chat = spec?.chat
          if (!event || !spec || !chat || event.data.subject?.system !== chat.system) return undefined
          name = spec.name
          const source = `integration:${spec.name}`
          const entries = await runEntries(deps.sessions, run)
          if (crashed && (isRouter(session) || !/^message\./.test(event.data.type) || !needsCrashNotice(entries, result, source)))
            return undefined
          const output = crashed ? crashNotice(result) : (result.output ?? lastAssistantText(entries))
          // A router's decision log ("Logged.", "… → NO_REPLY (…)") isn't an answer: live, both were posted.
          if (isRouter(session) && output && ROUTER_LOG_RE.test(output)) return undefined
          const answerTools = (spec.answerTools ?? []).map((t) => `mcp.${spec.name}.${t}`)
          if (!crashed && !needsExternalReply(entries, output, source, answerTools)) return undefined
          const call = chat.answer(event.data.subject, objectOf(event.data.payload), output!)
          if (!call) return undefined
          const instance = await deps.instanceFor(spec, run.data.employeeId)
          if (!instance.hasToken) {
            logger.warn(`${name} reply not posted: ${spec.label} is not set up for this employee`, { runId: run.id })
            return undefined
          }
          const r = await instance.callTool(call.tool, call.args)
          if (r.isError) {
            logger.warn(`${name} reply failed`, { runId: run.id, output: r.output })
            return undefined
          }
          if (deps.clock && !crashed) await markReplied({ sessions: deps.sessions, clock: deps.clock, logger }, run.id)
          await subscribeOnce(events, session, event.data.subject, false)
          // The answer may start a conversation of its own (a DM's top-level answer): replies to it come here too.
          const posted = chat.posted[call.tool]?.(objectOf(r.output))
          if (posted?.subject) await subscribeOnce(events, session, posted.subject, false)
          await followDm(events, session, posted?.dm ?? null)
          const post = postedMessage(chat.system, objectOf(r.output), {
            employeeId: run.data.employeeId,
            sessionId: session.id,
            runId: run.id,
            text: call.args.text,
          })
          if (post && deps.onPosted)
            await deps
              .onPosted(post)
              .catch((err) => logger.warn('could not remember the posted message', { runId: run.id, err: errorMessage(err) }))
        } catch (err) {
          logger.warn(`${name} reply: could not post the answer`, { runId: run.id, err: errorMessage(err) })
        }
        return undefined
      }),
    )

  for (const spec of chats) {
    // A session that posts in a chat hears the answers: replies in that conversation come to it, and in a DM,
    // the person's next messages there too (for DM_FOLLOW_MS). Live, a "ping me when done" in a DM was
    // answered there, and the person's follow-up in the DM started a new session through the router.
    const posted = spec.chat!.posted
    const prefix = `mcp.${spec.name}.`
    offs.push(
      deps.hooks.onTransform(afterToolCall, async (p) => {
        if (!p.tool.name.startsWith(prefix) || p.result.isError) return p
        const of = posted[p.tool.name.slice(prefix.length)]
        if (!of) return p
        try {
          const { subject, dm } = of(objectOf(p.result.output))
          if (subject) await subscribeOnce(events, p.session, subject, false)
          await followDm(events, p.session, dm)
          const post = postedMessage(spec.chat!.system, objectOf(p.result.output), {
            employeeId: p.session.data.employeeId,
            sessionId: p.session.id,
            runId: p.run.id,
            text: objectOf(p.args as Json).text,
          })
          if (post && deps.onPosted)
            await deps
              .onPosted(post)
              .catch((err) =>
                logger.warn('could not remember the posted message', { sessionId: p.session.id, err: errorMessage(err) }),
              )
        } catch (err) {
          logger.warn(`could not follow the ${spec.label} conversation`, { sessionId: p.session.id, err: errorMessage(err) })
        }
        return p
      }),
    )
  }

  const gitlab = deps.specs.gitlab
  const github = deps.specs.github
  if (gitlab || github) {
    // A push to a GitLab or GitHub repository subscribes the session to its branch, so the branch's pipelines and
    // pushes reach it directly (they used to fall through to the router, which forwarded them with a model call).
    // A repository on the employee's GitHub (github.com or its GITHUB_BASE_URL) is GitHub's; any other is GitLab's.
    offs.push(
      deps.hooks.onTransform(afterToolCall, async (p) => {
        if (p.tool.name !== 'git.push' || p.result.isError) return p
        const out = (p.result.output ?? {}) as { url?: unknown; pushed?: unknown }
        if (typeof out.url !== 'string' || typeof out.pushed !== 'string') return p
        let subject: Subject | null = null
        try {
          const githubBase = github ? (await deps.instanceFor(github, p.run.data.employeeId)).baseUrl : undefined
          const repo = github ? githubRepoPath(out.url, githubBase) : null
          if (repo) subject = { system: 'github', id: `${repo}@${out.pushed}` }
          else if (gitlab) {
            const path = gitlabProjectPath(out.url)
            if (path) subject = { system: 'gitlab', id: `${path}@${out.pushed}` }
          }
          if (subject) await subscribeOnce(events, p.session, subject, true)
        } catch (err) {
          logger.warn('could not subscribe to the pushed branch', { sessionId: p.session.id, err: errorMessage(err) })
        }
        return p
      }),
    )
  }
  if (github) {
    const tool = `mcp.${github.name}.create_pull_request`
    offs.push(
      deps.hooks.onTransform(afterToolCall, async (p) => {
        if (p.tool.name !== tool || p.result.isError) return p
        const subject = pullRequestSubject(p.result.output)
        if (!subject) {
          logger.warn('create_pull_request: no pull request subject in the result, not subscribed', { runId: p.run.id })
          return p
        }
        try {
          if (await subscribeOnce(events, p.session, subject, true))
            logger.info('subscribed to the pull request', { sessionId: p.session.id, subject: `${subject.system}:${subject.id}` })
        } catch (err) {
          logger.warn('could not subscribe to the pull request', { sessionId: p.session.id, err: errorMessage(err) })
        }
        return p
      }),
    )
  }
  if (gitlab) {
    const tool = `mcp.${gitlab.name}.create_merge_request`
    offs.push(
      deps.hooks.onTransform(afterToolCall, async (p) => {
        if (p.tool.name !== tool || p.result.isError) return p
        let subject: Subject | null = null
        try {
          subject = mergeRequestSubject(p.result.output, (await deps.instanceFor(gitlab, p.run.data.employeeId)).baseUrl)
        } catch (err) {
          logger.warn('create_merge_request: could not read the MR subject', { runId: p.run.id, err: errorMessage(err) })
        }
        if (!subject) {
          logger.warn('create_merge_request: no MR subject in the result, not subscribed', { runId: p.run.id })
          return p
        }
        try {
          if (await subscribeOnce(events, p.session, subject, true))
            logger.info('subscribed to the merge request', {
              sessionId: p.session.id,
              subject: `${subject.system}:${subject.id}`,
            })
        } catch (err) {
          logger.warn('could not subscribe to the merge request', { sessionId: p.session.id, err: errorMessage(err) })
        }
        return p
      }),
    )
  }

  return () => {
    for (const off of offs) off()
  }
}
