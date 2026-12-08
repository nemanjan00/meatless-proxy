import type { Json } from '@mp/core'
import { detectSecrets, replaceValues } from '@mp/secrets'
import type { Entry, Store, StoredRecord } from '@mp/store'
import { mapStrings } from './captured-secrets.ts'

/**
 * Finds keys people pasted before the harness took them out of messages (src/captured-secrets.ts), in what
 * is already stored: history entries, and records of a few kinds (events, chat messages, runs, sessions)
 * with their revisions. Reports how many it found where (never the values); with `apply`, replaces each
 * with a placeholder, everywhere it appears (older entries included), in place (`Store.entries.scrub`,
 * `Store.records.scrub`). The keys aren't saved: they were exposed, and should be rotated.
 */

export interface ScrubOptions {
  /** ISO date: entries created and records updated at or after it are scanned. */
  since: string
  /** Replace what was found. Default false: only report. */
  apply?: boolean
  /** Record kinds to scan. Default `event`, `message`, `run`, `session`. */
  kinds?: string[]
  /** Page size. Default 200. */
  pageSize?: number
}

export interface ScrubReport {
  since: string
  applied: boolean
  scanned: { entries: number; records: number }
  /** Distinct key-shaped values found. */
  values: number
  /** Where they are: entries per session (`(no session)` when an entry has none), records per kind. */
  entriesBySession: Record<string, number>
  recordsByKind: Record<string, number>
  /** The names they would have, by count: `OPENAI_API_KEY: 2`. Never the values. */
  names: Record<string, number>
  /** With `apply`: how many entries and record rows (records and revisions) were rewritten. */
  changed?: { entries: number; recordRows: number }
}

export const DEFAULT_SCRUB_KINDS = ['event', 'message', 'run', 'session']

/** Words that every finding's text contains one of (a provider prefix, or the word a generic value needs). */
const CANDIDATE_TERMS = [
  'sk-',
  'sk_',
  'rk_',
  'whsec_',
  'xox',
  'xapp-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'glpat-',
  'gldt-',
  'AKIA',
  'ASIA',
  'AIza',
  'lin_api_',
  'lin_oauth_',
  'hf_',
  'gsk_',
  'xai-',
  'npm_',
  'SG.',
  'PRIVATE KEY',
  'key',
  'token',
  'secret',
  'passw',
  'pwd',
  'bearer',
  'auth',
  'credential',
]

/** `[secret: NAME — removed]`: what a key found in stored history becomes. */
export const removedPlaceholder = (name: string) => `[secret: ${name} — removed]`

function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringsOf(x, out)
  return out
}

export async function scrubStoredSecrets(store: Store, o: ScrubOptions): Promise<ScrubReport> {
  const since = new Date(o.since)
  if (Number.isNaN(since.getTime())) throw new Error(`not a date: ${o.since}`)
  const sinceIso = since.toISOString()
  const pageSize = o.pageSize ?? 200
  const kinds = o.kinds ?? DEFAULT_SCRUB_KINDS

  /** value → the name it was found under first. */
  const found = new Map<string, string>()
  const names: Record<string, number> = {}
  const note = (v: unknown): number => {
    let n = 0
    for (const s of stringsOf(v))
      for (const d of detectSecrets(s)) {
        n++
        if (!found.has(d.value)) {
          found.set(d.value, d.name)
          names[d.name] = (names[d.name] ?? 0) + 1
        }
      }
    return n
  }

  // ── Entries: candidates by search, newest first, until they're older than `since` ──
  const entryHits = new Map<string, Entry>()
  const entriesBySession: Record<string, number> = {}
  const seen = new Set<string>()
  for (const text of CANDIDATE_TERMS) {
    for (let offset = 0; ; offset += pageSize) {
      const page = await store.entries.search({ text, limit: pageSize, offset })
      let older = false
      for (const e of page.items) {
        if (e.createdAt < sinceIso) {
          older = true
          continue
        }
        if (seen.has(e.id)) continue
        seen.add(e.id)
        if (note(e.content)) {
          entryHits.set(e.id, e)
          const session = typeof e.meta.sessionId === 'string' ? e.meta.sessionId : '(no session)'
          entriesBySession[session] = (entriesBySession[session] ?? 0) + 1
        }
      }
      if (older || page.items.length < pageSize) break
    }
  }

  // ── Records of the kinds asked for, and their revisions ──────────────────
  const recordHits: StoredRecord[] = []
  const recordsByKind: Record<string, number> = {}
  let recordsScanned = 0
  for (const kind of kinds) {
    for (let offset = 0; ; offset += pageSize) {
      const page = await store.records.query(kind, {
        where: [{ field: 'updatedAt', op: 'gte', value: sinceIso }],
        orderBy: { field: 'id', dir: 'asc' },
        limit: pageSize,
        offset,
      })
      for (const r of page.items) {
        recordsScanned++
        let n = note(r.data)
        for (const rev of await store.records.revisions(kind, r.id)) n += note(rev.data)
        if (n) {
          recordHits.push(r)
          recordsByKind[kind] = (recordsByKind[kind] ?? 0) + 1
        }
      }
      if (page.items.length < pageSize) break
    }
  }

  const report: ScrubReport = {
    since: sinceIso,
    applied: !!o.apply,
    scanned: { entries: seen.size, records: recordsScanned },
    values: found.size,
    entriesBySession,
    recordsByKind,
    names,
  }
  if (!o.apply || !found.size) return report

  // ── Replace: every value, wherever it is (older entries too), and anything else key-shaped there ──
  const map = new Map([...found].map(([v, name]) => [v, removedPlaceholder(name)]))
  const clean = <T>(v: T): T =>
    mapStrings(v, (s) => {
      let out = replaceValues(s, map)
      for (const d of detectSecrets(out)) out = out.split(d.value).join(removedPlaceholder(d.name))
      return out
    })
  const entries = new Map(entryHits)
  for (const v of found.keys())
    for (let offset = 0; ; offset += pageSize) {
      const page = await store.entries.search({ text: v, limit: pageSize, offset })
      for (const e of page.items) entries.set(e.id, e)
      if (page.items.length < pageSize) break
    }
  let changedEntries = 0
  for (const e of entries.values()) {
    const content = clean(e.content as Json)
    if (content === e.content) continue
    await store.entries.scrub(e.id, content)
    changedEntries++
  }
  let recordRows = 0
  for (const r of recordHits) recordRows += await store.records.scrub(r.kind, r.id, clean)
  report.changed = { entries: changedEntries, recordRows }
  return report
}

/** The report as lines for a terminal: counts only. */
export function formatScrubReport(r: ScrubReport): string {
  const lines = [
    `Scanned ${r.scanned.entries} history entries and ${r.scanned.records} records changed since ${r.since}.`,
    `Found ${r.values} key-shaped value${r.values === 1 ? '' : 's'}.`,
  ]
  const names = Object.entries(r.names)
  if (names.length) lines.push(`  as: ${names.map(([n, c]) => `${n} (${c})`).join(', ')}`)
  const sessions = Object.entries(r.entriesBySession).sort((a, b) => b[1] - a[1])
  if (sessions.length) {
    lines.push('Entries per session:')
    for (const [s, n] of sessions) lines.push(`  ${s}: ${n}`)
  }
  const kinds = Object.entries(r.recordsByKind)
  if (kinds.length) {
    lines.push('Records per kind:')
    for (const [k, n] of kinds) lines.push(`  ${k}: ${n}`)
  }
  if (r.changed)
    lines.push(`Replaced them in ${r.changed.entries} entries and ${r.changed.recordRows} record rows (with revisions).`)
  return lines.join('\n')
}
