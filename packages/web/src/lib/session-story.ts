import type { ApiEntry, EventEntryContent, SessionListItem, SessionOutcome, SessionPlace, SessionStartedFrom } from '@mp/api'
import type { ChatPlan } from '@/lib/chat-messages.ts'
import { agoPhrase } from '@/lib/format.ts'
import { systemLabel } from '@/lib/glossary.ts'
import { mrkdwnToText } from '@/lib/mrkdwn.tsx'
import type { StatusKey } from '@/lib/status.ts'

/**
 * A session told as a story for people who don't know the harness: who asked which employee for what, where,
 * and how it stands, in plain words ("Ana asked Billing Bot in #billing", "Done 2h ago — sent the report").
 */

/** What kind of place, for its icon. */
export type PlaceKind = 'channel' | 'dm' | 'schedule' | 'system' | 'intake' | 'session' | 'procedure' | 'manual'

/** Systems whose events come on a timer. */
const TIMERS = new Set(['timer', 'schedule', 'scheduler', 'cron'])
/** Sources that mean a person used the web app or the API. */
const BY_HAND = new Set(['ui', 'api', 'web'])

/**
 * Where the work came in, as a phrase that follows a name: "in #billing", "in a Slack DM", "from Linear",
 * "on a schedule". Without a place (a session another session or an intake started), by how it started.
 */
export function wherePhrase(
  place: SessionPlace | undefined,
  startedFrom?: SessionStartedFrom,
): { text: string; kind: PlaceKind } {
  if (place) {
    const sys = place.system.toLowerCase()
    if (sys === 'chat' || sys === 'mp') {
      if (place.dm) return { text: 'in a DM', kind: 'dm' }
      return place.channel ? { text: `in #${place.channel}`, kind: 'channel' } : { text: 'in chat', kind: 'channel' }
    }
    if (sys === 'slack' || sys === 'telegram' || sys === 'whatsapp') {
      const name = systemLabel(sys)
      if (place.dm) return { text: `in a ${name} DM`, kind: 'dm' }
      if (place.channel)
        return { text: sys === 'slack' ? `in ${name} #${place.channel}` : `in ${name} ${place.channel}`, kind: 'channel' }
      return { text: `in ${name}`, kind: 'channel' }
    }
    if (TIMERS.has(sys)) return { text: 'on a schedule', kind: 'schedule' }
    if (BY_HAND.has(sys)) return { text: 'from the web app', kind: 'manual' }
    if (sys === 'webhook' || sys === 'webhooks') return { text: 'from a webhook', kind: 'system' }
    return { text: `from ${systemLabel(sys)}`, kind: 'system' }
  }
  switch (startedFrom) {
    case 'chat':
      return { text: 'in chat', kind: 'channel' }
    case 'handoff':
      return { text: 'through intake', kind: 'intake' }
    case 'session':
      return { text: 'from another session', kind: 'session' }
    case 'procedure':
      return { text: 'for a procedure', kind: 'procedure' }
    case 'trigger':
      return { text: 'from a trigger', kind: 'system' }
    case 'router':
      return { text: 'reading everything that comes in', kind: 'intake' }
    default:
      return { text: 'started by hand', kind: 'manual' }
  }
}

/** A last outcome without the stdlib's `failed: ` prefix (it says failed itself). */
const outcomeText = (o?: SessionOutcome) => o?.lastOutcome?.replace(/^failed:\s*/i, '').trim() || undefined

/**
 * How a session stands, in plain words: "Working on it", "Waiting for review of mp/fix-login",
 * "Done 2h ago — sent the report", "Failed — couldn't reach Stripe".
 */
export function statusSentence(
  status: StatusKey,
  o: { outcome?: SessionOutcome; lastActivityAt?: string; waitingOn?: string },
  now: number = Date.now(),
): { lead: string; rest?: string } {
  const outcome = outcomeText(o.outcome)
  const when = o.outcome?.lastOutcomeAt ?? o.lastActivityAt
  const ago = when ? agoPhrase(when, now) : ''
  const waiting = o.waitingOn ?? o.outcome?.waitingFor?.[0]
  // Not working now and something it waits for: that's what matters (a review, a person).
  if (waiting && (status === 'queued' || status === 'idle')) return { lead: `Waiting for ${waiting}` }
  switch (status) {
    case 'running':
      return { lead: 'Working on it' }
    case 'queued':
      return { lead: 'Starting soon' }
    case 'paused':
      return { lead: 'Paused', rest: 'needs someone to look' }
    case 'suspended':
    case 'waiting':
      return { lead: waiting ? `Waiting for ${waiting}` : 'Waiting for a reply' }
    case 'idle':
      return { lead: ago ? `Last active ${ago}` : 'Ready for more', ...(outcome ? { rest: outcome } : {}) }
    case 'completed':
      return { lead: ago ? `Done ${ago}` : 'Done', ...(outcome ? { rest: outcome } : {}) }
    case 'failed':
      return outcome ? { lead: 'Failed', rest: outcome } : { lead: ago ? `Failed ${ago}` : 'Failed' }
    case 'cancelled':
      return { lead: ago ? `Stopped ${ago}` : 'Stopped', ...(outcome ? { rest: outcome } : {}) }
  }
}

/** The sentence as one string ("Done 2h ago — sent the report"). */
export const statusText = (s: { lead: string; rest?: string }) => (s.rest ? `${s.lead} — ${s.rest}` : s.lead)

/** Day groups of the list, newest first. */
export type DayGroup = 'Today' | 'Yesterday' | 'Earlier'
export const DAY_GROUPS: DayGroup[] = ['Today', 'Yesterday', 'Earlier']

/** Which day group a time falls in, in the viewer's time zone. */
export function dayGroup(iso: string, now: number = Date.now()): DayGroup {
  const d = new Date(iso)
  const today = new Date(now)
  if (d.toDateString() === today.toDateString()) return 'Today'
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return 'Earlier'
}

/**
 * Background sessions: an employee's intake (it reads everything that comes in) and context sessions (a standing
 * session a procedure or a trigger keeps). People rarely open them, so the list hides them unless asked.
 */
export function isBackground(row: Pick<SessionListItem, 'session' | 'startedFrom'>): boolean {
  const meta = row.session.data.meta ?? {}
  return row.startedFrom === 'router' || meta.context === true || meta.role === 'router' || meta.role === 'router-retired'
}

/** Markdown and Slack markup down to plain words, for a one-paragraph quote. */
function plain(text: string, format: 'mrkdwn' | 'markdown' | 'plain'): string {
  const t = format === 'mrkdwn' ? mrkdwnToText(text) : text
  return t
    .replace(/\[\[[a-z]+:[^|\]]+\|([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n?\[(image|file):[^\]]*\]/g, '')
    .replace(/(^|\n)\s*(#+|>)\s*/g, '$1')
    .replace(/[*~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * What was asked, in the asker's words: the first message that came in (a chat message as written), else the
 * first event's text without its header, else the first message typed in the web app.
 */
export function requestText(
  entries: ApiEntry[],
  plan: Pick<ChatPlan, 'messages'>,
): { text: string; from?: string | undefined } | undefined {
  for (const e of entries) {
    if (e.kind === 'event') {
      const m = plan.messages.get(e.id)
      if (m) {
        if (m.direction !== 'in' || m.kind !== 'message' || m.relay) continue
        const text = plain(m.text, m.format)
        if (text) return { text, from: m.author?.name }
        continue
      }
      const c = e.content as unknown as EventEntryContent
      if (c.expectedToAct === false) continue
      const text = plain(
        c.text
          .replace(/^\[[^\]]*\]\s*/, '')
          .replace(/^#[\w-]+:\s*/, '')
          .trim(),
        'plain',
      )
      if (text) return { text }
    }
    if (e.kind === 'user') {
      const text = plain((e.content as { text?: string }).text ?? '', 'markdown')
      if (text) return { text }
    }
  }
  return undefined
}
