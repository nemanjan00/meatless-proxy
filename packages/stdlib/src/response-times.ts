import { errorMessage, type Json } from '@mp/core'
import type { Run, RunResponse } from '@mp/sessions'
import type { StdlibDeps } from './types.ts'

/**
 * Response times (docs/spec.md#response-times): for a run started by a person's message, when the first reply
 * reached them and when the run finished, kept on the run record (`data.response`) so Usage → Activity and the
 * housekeeping review aggregate them in one query. The registration is in `registerPolicies`; this file has
 * the parts other layers call too (`markReplied`, for a reply the server posts on a run's behalf).
 */

/** Runs remembered as started (or not a person's) and as replied, per process. */
const MAX_REMEMBERED = 10_000

const remember = <T>(m: Map<string, T>, key: string, value: T) => {
  if (m.size >= MAX_REMEMBERED) m.delete(m.keys().next().value!)
  m.set(key, value)
}

const replied = new Map<string, true>()

const secondsBetween = (from: string, to: number) => Math.max(0, Math.round((to - Date.parse(from)) / 1000))

const objectOf = (v: Json | undefined): Record<string, Json> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Json>) : {}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)

/** Where a message was asked, from its event payload: a harness chat channel, a Slack channel, a Telegram chat. */
async function channelOf(
  deps: Pick<StdlibDeps, 'chat'>,
  source: string,
  payload: Record<string, Json>,
): Promise<{ channel?: string; channelName?: string }> {
  if (source === 'chat' && typeof payload.channelId === 'string') {
    const ch = await deps.chat.getChannel(payload.channelId).catch(() => null)
    const name = ch ? (ch.data.dm ? 'DM' : `#${ch.data.name}`) : undefined
    return { channel: payload.channelId, ...(name ? { channelName: name } : {}) }
  }
  const channel = str(payload.channel) ?? str(payload.chat_id)
  if (!channel) return {}
  const dm = payload.channel_type === 'im' || payload.dm === true || payload.chat_type === 'private'
  const name = dm ? 'DM' : str(payload.channel_name) ? `#${payload.channel_name}` : str(payload.chat_title)
  return { channel, ...(name ? { channelName: name } : {}) }
}

/**
 * What a run's response times start from: the message that started it, when a person (not an employee, an agent
 * or a schedule) sent it. Null for any other run.
 */
export async function responseStart(
  deps: Pick<StdlibDeps, 'events' | 'directory' | 'chat'>,
  run: Pick<Run, 'data'>,
): Promise<RunResponse | null> {
  const eventId = run.data.cause?.eventId
  if (!eventId) return null
  const event = await deps.events.get(eventId)
  const personId = event?.data.actorContactId
  if (!event || !personId || event.data.source === 'schedule') return null
  const contact = await deps.directory.contacts.get(personId)
  if (!contact || (contact.data.kind ?? 'person') !== 'person') return null
  return {
    askedAt: event.data.receivedAt ?? event.createdAt,
    personId,
    ...(await channelOf(deps, event.data.source, objectOf(event.data.payload))),
  }
}

/**
 * Records that a reply reached the person who asked for the run, now, unless one already did. Only for runs whose
 * response times are kept (`data.response` set when the run started working). The server calls it when it posts
 * a run's final answer for it (the Slack or Telegram answer).
 */
export async function markReplied(deps: Pick<StdlibDeps, 'sessions' | 'clock' | 'logger'>, runId: string): Promise<void> {
  if (replied.has(runId)) return
  remember(replied, runId, true)
  try {
    const run = await deps.sessions.getRun(runId)
    const r = run?.data.response
    if (!run || !r || r.firstReplyAt) return
    const now = deps.clock.now()
    await deps.sessions.updateRun(runId, {
      response: { ...r, firstReplyAt: new Date(now).toISOString(), firstReplyS: secondsBetween(r.askedAt, now) },
    })
  } catch (err) {
    replied.delete(runId)
    deps.logger.warn('response times: could not record the reply', { runId, err: errorMessage(err) })
  }
}

/** Starts a run's response times once, at its first model call (null: not a person's request). */
export function responseStarter(deps: Pick<StdlibDeps, 'sessions' | 'events' | 'directory' | 'chat' | 'logger'>) {
  const started = new Map<string, boolean>()
  return async (run: Run): Promise<void> => {
    if (started.has(run.id)) return
    remember(started, run.id, true)
    try {
      const fresh = (await deps.sessions.getRun(run.id)) ?? run
      if (fresh.data.response) return
      const r = await responseStart(deps, fresh)
      if (r) await deps.sessions.updateRun(run.id, { response: r })
    } catch (err) {
      started.delete(run.id)
      deps.logger.warn('response times: could not start', { runId: run.id, err: errorMessage(err) })
    }
  }
}

/** The run's response with how it ended, at `endedAt`. */
export function finishedResponse(r: RunResponse, endedAt: number, outcome: NonNullable<RunResponse['outcome']>): RunResponse {
  return { ...r, doneS: secondsBetween(r.askedAt, endedAt), outcome: r.firstReplyAt ? 'replied' : outcome }
}
