import type * as Api from '@mp/api'
import { STRUGGLE_KINDS } from '@mp/api'
import type { EventData } from '@mp/events'
import type { RunData } from '@mp/sessions'
import type { StoredRecord } from '@mp/store'
import type { Services } from '../services.ts'

/**
 * The review's struggle report (docs/spec.md#housekeeping): where people struggled with an employee over the
 * period, from its runs' response times (`run.data.response`), the messages that started them or reached them
 * while they worked, its own words, and the review's other signals. Deterministic heuristics; the worst few of
 * each kind, with links to the sessions.
 */

/** Each kind lists at most this many, worst first. */
export const MAX_PER_KIND = 5
/** A person's message again in the same thread within this long counts as asking again. */
export const REPEAT_WINDOW_MS = 60 * 60_000
/** Runs a person asked for that the report reads at most. */
const MAX_RUNS = 500
/** Admissions the report reads at most per phrase. */
const MAX_ADMISSIONS = 50
const QUOTE_CHARS = 160
/** Two messages this alike (shared words over all words) are the same request. */
const SAME_REQUEST = 0.6

/**
 * Phrases the heuristics look for, in the languages people write to the employees in. Matched case-insensitively
 * as whole words. Add a language here, nowhere else.
 *
 * - `nudge`: a whole message that only asks again ("?", "any update?").
 * - `correction`: a person telling the employee it was wrong or incomplete.
 * - `admission`: the employee saying it was wrong ("you're right, it was missing").
 */
export const STRUGGLE_PHRASES = {
  nudge: [
    '?',
    'any update',
    'any updates',
    'any news',
    'update?',
    'status?',
    'ping',
    'bump',
    'hello?',
    'anyone?',
    'still waiting',
    'still there?',
    // Serbian, Croatian, Bosnian (Latin and Cyrillic)
    'ima li šta novo',
    'ima li sta novo',
    'ima li vesti',
    'ima li novosti',
    'halo?',
    'ništa?',
    'nista?',
    'и?',
    'има ли шта ново',
    // German, Spanish, French
    'gibt es neuigkeiten',
    'alguna novedad',
    'des nouvelles',
  ],
  correction: [
    'wrong',
    'not right',
    'not correct',
    'incorrect',
    'missing',
    'you missed',
    'you forgot',
    'not what i asked',
    "that's not it",
    'not true',
    // Serbian, Croatian, Bosnian (Latin and Cyrillic)
    'nije tačno',
    'nije tacno',
    'netačno',
    'netacno',
    'pogrešno',
    'pogresno',
    'fali',
    'nedostaje',
    'nije dobro',
    'ne valja',
    'zaboravio si',
    'zaboravila si',
    'nije istina',
    'није тачно',
    'погрешно',
    'фали',
    'недостаје',
    // German, Spanish, French, Portuguese, Italian
    'falsch',
    'stimmt nicht',
    'fehlt',
    'incorrecto',
    'está mal',
    "c'est faux",
    'pas correct',
    'il manque',
    'errado',
    'sbagliato',
  ],
  admission: [
    "you're right",
    'you’re right',
    'you are right',
    'my mistake',
    'i was wrong',
    'good catch',
    'i missed',
    'i overlooked',
    'u pravu si',
    'u pravu ste',
    'imaš pravo',
    'imate pravo',
    'moja greška',
    'moja greska',
    'у праву си',
    'du hast recht',
    'tienes razón',
    'vous avez raison',
  ],
} as const

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** A phrase as a whole word or words: no letter right before or after it. */
const phraseRe = (phrases: readonly string[]) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases.map(escapeRe).join('|')})(?![\\p{L}\\p{N}])`, 'iu')

const CORRECTION_RE = phraseRe(STRUGGLE_PHRASES.correction)
const ADMISSION_RE = phraseRe(STRUGGLE_PHRASES.admission)
const NUDGE_RE = new RegExp(`^\\s*(?:${STRUGGLE_PHRASES.nudge.map(escapeRe).join('|')})[\\s?!.]*$`, 'iu')

/** Whether a message only asks again. */
export const isNudge = (text: string) => NUDGE_RE.test(text.trim()) || /^\s*\?+\s*$/.test(text)
/** Whether a person's message says the employee got it wrong or left something out. */
export const isCorrection = (text: string) => CORRECTION_RE.test(text)
/** Whether the employee's text admits it was wrong. */
export const isAdmission = (text: string) => ADMISSION_RE.test(text)

const words = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
/** Whether two messages ask the same thing (most of their words shared). */
export function sameRequest(a: string, b: string): boolean {
  const x = words(a)
  const y = words(b)
  if (x.size < 2 || y.size < 2) return a.trim().toLowerCase() === b.trim().toLowerCase() && !!a.trim()
  let shared = 0
  for (const w of x) if (y.has(w)) shared++
  return shared / (x.size + y.size - shared) >= SAME_REQUEST
}

const clip = (t: string, n = QUOTE_CHARS) => {
  const flat = t.replace(/\s+/g, ' ').trim()
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat
}

/** A wait in words: "40 s", "42 min", "3 h 5 min", "2 days". */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`
  const min = Math.round(seconds / 60)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`
  return `${Math.round(h / 24)} days`
}

/** A message a person sent that a run of the employee took. */
interface Asked {
  eventId: string
  at: string
  personId: string
  subject: string
  text: string
  run: StoredRecord<RunData>
}

/** A missing-access error the review saw, with the run it happened in. */
export interface AccessHit {
  tool: string
  message: string
  runId?: string
  sessionId?: string
  at: string
}

interface Scored extends Api.ReviewStruggle {
  score: number
}

/** The text a person wrote: the raw message in the payload when there is one, else the event's text. */
const messageText = (e: EventData): string => {
  const p = e.payload
  if (p && typeof p === 'object' && !Array.isArray(p) && typeof (p as Record<string, unknown>).text === 'string')
    return (p as Record<string, string>).text!
  return e.text ?? ''
}

/** The struggle report for one employee over `[since, until]`. */
export async function gatherStruggles(
  s: Services,
  employeeId: string,
  since: string,
  until: string,
  o: {
    slowReplyS: number
    accessHits: AccessHit[]
    waiting: { runId: string; sessionId: string; since: string; why: string }[]
    /** How many of each kind it lists. Default `MAX_PER_KIND`. */
    perKind?: number
  },
): Promise<Api.ReviewStruggles> {
  const now = Date.parse(until)
  const names = new Map<string, Promise<string | null>>()
  const personName = (id: string | undefined) => {
    if (!id) return Promise.resolve(null)
    if (!names.has(id))
      names.set(
        id,
        s.directory.contacts.get(id).then((c) => (c && c.data.kind === 'person' ? c.data.name : null)),
      )
    return names.get(id)!
  }
  const found: Record<Api.StruggleKind, Scored[]> = {
    no_reply: [],
    slow_reply: [],
    repeated: [],
    correction: [],
    missing_access: [],
    waiting: [],
  }

  // The runs people asked for in the period, oldest first.
  const runs = (
    await s.records.query<RunData>('run', {
      where: [
        { field: 'employeeId', op: 'eq', value: employeeId },
        { field: 'createdAt', op: 'gte', value: since },
        { field: 'createdAt', op: 'lte', value: until },
        { field: 'response.askedAt', op: 'exists', value: true },
      ],
      orderBy: { field: 'createdAt', dir: 'asc' },
      limit: MAX_RUNS,
    })
  ).items

  // The messages they took: what started each, and what reached each while it worked.
  const runOf = new Map<string, StoredRecord<RunData>>()
  for (const r of runs) {
    if (r.data.cause.eventId) runOf.set(r.data.cause.eventId, r)
    for (const q of r.data.requests ?? []) if (!runOf.has(q.eventId)) runOf.set(q.eventId, r)
  }
  const ids = [...runOf.keys()]
  const events: StoredRecord<EventData>[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const page = await s.records.query<EventData>('event', { where: [{ field: 'id', op: 'in', value: ids.slice(i, i + 200) }] })
    events.push(...page.items)
  }
  const asked: Asked[] = events
    .filter((e) => !!e.data.actorContactId)
    .map((e) => ({
      eventId: e.id,
      at: e.data.receivedAt ?? e.createdAt,
      personId: e.data.actorContactId!,
      subject: e.data.subjectKey ?? `event:${e.id}`,
      text: messageText(e.data),
      run: runOf.get(e.id)!,
    }))
    .sort((a, b) => (a.at < b.at ? -1 : 1))
  const textOf = new Map(asked.map((a) => [a.eventId, a.text]))

  const where = (r: StoredRecord<RunData>) => r.data.response?.channelName ?? r.data.response?.channel ?? r.data.cause.source
  const item = (kind: Api.StruggleKind, score: number, x: Omit<Api.ReviewStruggle, 'kind'>) => {
    found[kind].push({ kind, score, ...x })
  }

  // No reply, and slow first replies.
  for (const r of runs) {
    const res = r.data.response!
    const quote = r.data.cause.eventId ? textOf.get(r.data.cause.eventId) : undefined
    const base = {
      personId: res.personId,
      where: where(r),
      sessionId: r.data.sessionId,
      runId: r.id,
      at: res.askedAt,
      ...(quote ? { quote: clip(quote) } : {}),
    }
    if (res.outcome === 'unanswered')
      item('no_reply', res.doneS ?? (now - Date.parse(res.askedAt)) / 1000, { ...base, text: 'no reply reached them' })
    else if (res.firstReplyS !== undefined && res.firstReplyS > o.slowReplyS)
      item('slow_reply', res.firstReplyS, { ...base, text: `first reply after ${waitText(res.firstReplyS)}` })
  }

  // Asking again, and corrections, per person and thread. When the employee had replied, from the runs' first replies.
  const replies = new Map<string, string[]>()
  for (const r of runs) {
    const at = r.data.response?.firstReplyAt
    const subject = asked.find((a) => a.run.id === r.id)?.subject
    if (at && subject) replies.set(subject, [...(replies.get(subject) ?? []), at])
  }
  const repliedBetween = (subject: string, from: string, to: string) =>
    (replies.get(subject) ?? []).some((at) => at > from && at < to)
  const repliedBefore = (subject: string, to: string) => (replies.get(subject) ?? []).some((at) => at < to)
  const earlier = new Map<string, Asked[]>()
  for (const a of asked) {
    const key = `${a.personId}|${a.subject}`
    const before = earlier.get(key) ?? []
    earlier.set(key, [...before, a])
    const base = {
      personId: a.personId,
      where: where(a.run),
      sessionId: a.run.data.sessionId,
      runId: a.run.id,
      at: a.at,
      quote: clip(a.text),
    }
    // Their messages in the thread shortly before this one, with no reply since.
    const recent = before.filter(
      (p) => Date.parse(a.at) - Date.parse(p.at) <= REPEAT_WINDOW_MS && !repliedBetween(a.subject, p.at, a.at),
    )
    const last = recent[recent.length - 1]
    const same = recent.find((p) => !isNudge(p.text) && sameRequest(a.text, p.text))
    if (last && isNudge(a.text)) {
      const gap = (Date.parse(a.at) - Date.parse(last.at)) / 1000
      item('repeated', -gap, { ...base, text: `asked again after ${waitText(gap)} without a reply` })
    } else if (same) {
      const gap = (Date.parse(a.at) - Date.parse(same.at)) / 1000
      item('repeated', -gap, { ...base, text: `sent the same request again after ${waitText(gap)}` })
    }
    // A correction answers something the employee said: only after it had replied in that thread.
    if (isCorrection(a.text) && repliedBefore(a.subject, a.at))
      item('correction', Date.parse(a.at), { ...base, text: 'said it was wrong or incomplete' })
  }

  // The employee admitting it was wrong.
  const admissions = new Map<string, Scored>()
  for (const phrase of STRUGGLE_PHRASES.admission) {
    const hits = await s.store.entries.search<{ text?: string | null }>({
      text: phrase,
      kinds: ['assistant'],
      meta: { employeeId },
      limit: MAX_ADMISSIONS,
    })
    for (const e of hits.items) {
      const text = e.content?.text ?? ''
      if (admissions.has(e.id) || e.createdAt < since || e.createdAt > until || !isAdmission(text)) continue
      const runId = typeof e.meta.runId === 'string' ? e.meta.runId : undefined
      const run = runId ? await s.sessions.getRun(runId) : null
      admissions.set(e.id, {
        kind: 'correction',
        score: Date.parse(e.createdAt),
        text: 'it said it had been wrong',
        quote: clip(text),
        ...(run?.data.requesterId ? { personId: run.data.requesterId } : {}),
        ...(typeof e.meta.sessionId === 'string' ? { sessionId: e.meta.sessionId } : {}),
        ...(runId ? { runId } : {}),
        ...(run?.data.response ? { where: where(run) } : {}),
        at: e.createdAt,
      })
    }
  }
  found.correction.push(...admissions.values())

  // Missing access, with whose request hit it: one line per tool and person.
  const access = new Map<string, Scored & { n: number }>()
  for (const h of o.accessHits) {
    const run = h.runId ? await s.sessions.getRun(h.runId) : null
    const personId = run?.data.requesterId
    const key = `${h.tool}|${personId ?? ''}`
    const a = access.get(key)
    if (a) {
      a.n++
      a.score = a.n
      a.text = `${h.tool} failed ${a.n} times for missing access`
      continue
    }
    access.set(key, {
      kind: 'missing_access',
      score: 1,
      n: 1,
      text: `${h.tool} failed for missing access`,
      quote: clip(h.message),
      ...(personId ? { personId } : {}),
      ...(h.sessionId ? { sessionId: h.sessionId } : {}),
      ...(h.runId ? { runId: h.runId } : {}),
      at: h.at,
    })
  }
  found.missing_access.push(...[...access.values()].map(({ n: _n, ...x }) => x))

  // Paused or stuck runs a person waits on.
  for (const w of o.waiting) {
    const run = await s.sessions.getRun(w.runId)
    const personId = run?.data.response?.personId ?? run?.data.requesterId
    if (!run || !personId || !(await personName(personId))) continue
    const from = run.data.response?.askedAt ?? run.createdAt
    const waited = Math.max(0, (now - Date.parse(from)) / 1000)
    const replied = !!run.data.response?.firstReplyAt
    item('waiting', waited, {
      text: `${w.why} for ${waitText(waited)}${replied ? '' : ', no reply yet'}`,
      personId,
      sessionId: w.sessionId,
      runId: w.runId,
      at: from,
      ...(run.data.response ? { where: where(run) } : {}),
    })
  }

  const counts = Object.fromEntries(STRUGGLE_KINDS.map((k) => [k, found[k].length])) as Record<Api.StruggleKind, number>
  const items: Api.ReviewStruggle[] = []
  for (const k of STRUGGLE_KINDS) {
    const worst = found[k].sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : -1)).slice(0, o.perKind ?? MAX_PER_KIND)
    for (const { score: _score, ...x } of worst) {
      const name = await personName(x.personId)
      items.push({ ...x, ...(name ? { personName: name } : {}) })
    }
  }
  return { counts, items }
}

const LABELS: Record<Api.StruggleKind, [string, string]> = {
  no_reply: ['request got no reply', 'requests got no reply'],
  slow_reply: ['slow first reply', 'slow first replies'],
  repeated: ['person asked again', 'times people asked again'],
  correction: ['correction', 'corrections'],
  missing_access: ['missing-access error', 'missing-access errors'],
  waiting: ['person waits on a paused or stuck run', 'people wait on paused or stuck runs'],
}

/** The struggles as counts in one line ("2 requests got no reply, 1 correction"), or null when there are none. */
export function strugglesLine(st: Api.ReviewStruggles | undefined): string | null {
  if (!st) return null
  const parts = STRUGGLE_KINDS.filter((k) => st.counts[k]).map((k) => `${st.counts[k]} ${LABELS[k][st.counts[k] === 1 ? 0 : 1]}`)
  return parts.length ? parts.join(', ') : null
}
