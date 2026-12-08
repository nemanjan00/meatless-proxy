/**
 * Fuzzy matching, fzf style: the query's characters must appear in the text in order (a subsequence), and the
 * best placement wins. Matches at word starts, in runs and near each other score higher, so "bilapi" ranks
 * "billing-api" above "bill-collector-pipeline-api". Lower case queries ignore case; a query with an upper case
 * letter matches case (smart case).
 */

/** Points for each matched character. */
export const SCORE_MATCH = 16
/** Bonus for a match at the start of the text or right after a separator (`-`, `_`, `/`, `.`, space). */
export const BONUS_BOUNDARY = 10
/** Bonus for an upper case letter after a lower case one (`billingApi`). */
export const BONUS_CAMEL = 8
/** Bonus for a match right after the previous one. */
export const BONUS_CONSECUTIVE = 6
/** Penalty for starting a gap between two matches, and for each further skipped character. */
export const PENALTY_GAP_START = 3
export const PENALTY_GAP_EXTENSION = 1

/** A match: its score (higher is better) and the matched character positions in the text, ascending. */
export interface FuzzyMatch {
  score: number
  positions: number[]
}

const SEPARATORS = new Set(['-', '_', '/', '.', ' ', ':', '@', '#'])
const NONE = Number.NEGATIVE_INFINITY

const isUpper = (c: string) => c !== c.toLowerCase() && c === c.toUpperCase()
const isLower = (c: string) => c !== c.toUpperCase() && c === c.toLowerCase()

/** The bonus a match earns at position `j` of `text`. */
function bonusAt(text: string, j: number): number {
  if (j === 0) return BONUS_BOUNDARY
  const prev = text[j - 1]!
  if (SEPARATORS.has(prev)) return BONUS_BOUNDARY
  if (isUpper(text[j]!) && isLower(prev)) return BONUS_CAMEL
  return 0
}

/**
 * Matches `query` against `text`. Null when the query isn't a subsequence of the text. An empty query matches
 * everything with score 0. Whitespace in the query is ignored here; `fuzzyMatchTerms` splits on it.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.replace(/\s+/g, '')
  if (!q) return { score: 0, positions: [] }
  const caseSensitive = /[A-Z]/.test(q)
  const fold = (s: string) => (caseSensitive ? s : s.toLowerCase())
  const qs = fold(q)
  const ts = fold(text)
  const m = qs.length
  const n = ts.length
  if (m > n) return null

  // Quick reject: is it a subsequence at all?
  let k = 0
  for (let j = 0; j < n && k < m; j++) if (ts[j] === qs[k]) k++
  if (k < m) return null

  // score[i][j]: the best score with query[i] matched at text[j]. from[i][j]: where query[i-1] was matched.
  const score: number[][] = []
  const from: number[][] = []
  const bonus = Array.from({ length: n }, (_, j) => bonusAt(text, j))
  for (let i = 0; i < m; i++) {
    const row = new Array<number>(n).fill(NONE)
    const back = new Array<number>(n).fill(-1)
    const prev = score[i - 1]
    // The best earlier match of query[i-1] with a gap before j, and where it was.
    let gapBest = NONE
    let gapAt = -1
    for (let j = i; j < n; j++) {
      if (prev && j >= 2) {
        gapBest -= PENALTY_GAP_EXTENSION
        const startGap = prev[j - 2]! - PENALTY_GAP_START
        if (startGap >= gapBest) {
          gapBest = startGap
          gapAt = j - 2
        }
      }
      if (ts[j] !== qs[i]) continue
      const own = SCORE_MATCH + bonus[j]!
      if (!prev) {
        row[j] = own
        continue
      }
      const run = j >= 1 && prev[j - 1]! > NONE ? prev[j - 1]! + BONUS_CONSECUTIVE : NONE
      if (run === NONE && gapBest === NONE) continue
      if (run >= gapBest) {
        row[j] = own + run
        back[j] = j - 1
      } else {
        row[j] = own + gapBest
        back[j] = gapAt
      }
    }
    score.push(row)
    from.push(back)
  }

  const last = score[m - 1]!
  let end = -1
  for (let j = 0; j < n; j++) if (last[j]! > NONE && (end < 0 || last[j]! > last[end]!)) end = j
  if (end < 0) return null
  const positions = new Array<number>(m)
  let j = end
  for (let i = m - 1; i >= 0; i--) {
    positions[i] = j
    j = from[i]![j]!
  }
  return { score: last[end]!, positions }
}

/**
 * Matches a query of space-separated terms against one text: every term must match. The score is the sum, the
 * positions the union.
 */
export function fuzzyMatchTerms(query: string, text: string): FuzzyMatch | null {
  const terms = query.trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return { score: 0, positions: [] }
  const found = terms.map((t) => fuzzyMatch(t, text))
  if (found.some((f) => !f)) return null
  const positions = [...new Set(found.flatMap((f) => f!.positions))].sort((a, b) => a - b)
  return { score: found.reduce((s, f) => s + f!.score, 0), positions }
}

/** A field to search: its name, its text, and a weight its score is multiplied by (1 for the main field). */
export interface FuzzyField {
  name: string
  text: string
  weight?: number
}

/** The best match of a query over several fields: each term must match some field. */
export interface FuzzyFieldsMatch {
  score: number
  /** Matched positions per field name. */
  positions: Record<string, number[]>
  /** The field with the best match of the first term (to show when it isn't the title). */
  best: string
}

/**
 * Matches a query against several fields of one item (a name, aliases, a description). Each space-separated
 * term may match a different field; the item matches when every term matches one.
 */
export function fuzzyMatchFields(query: string, fields: FuzzyField[]): FuzzyFieldsMatch | null {
  const terms = query.trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return { score: 0, positions: {}, best: fields[0]?.name ?? '' }
  const positions: Record<string, number[]> = {}
  let total = 0
  let best = ''
  for (const term of terms) {
    let top: { field: FuzzyField; match: FuzzyMatch; score: number } | null = null
    for (const field of fields) {
      if (!field.text) continue
      const match = fuzzyMatch(term, field.text)
      if (!match) continue
      // Shorter texts win ties: "api" in "billing-api" beats it in a paragraph.
      const score = match.score * (field.weight ?? 1) - field.text.length / 1000
      if (!top || score > top.score) top = { field, match, score }
    }
    if (!top) return null
    total += top.score
    if (!best) best = top.field.name
    positions[top.field.name] = [...new Set([...(positions[top.field.name] ?? []), ...top.match.positions])].sort((a, b) => a - b)
  }
  return { score: total, positions, best }
}

/** Splits a text into runs of matched and unmatched characters, for highlighting. */
export function highlightRuns(text: string, positions: readonly number[]): { text: string; match: boolean }[] {
  const hit = new Set(positions)
  const runs: { text: string; match: boolean }[] = []
  for (let j = 0; j < text.length; j++) {
    const match = hit.has(j)
    const last = runs[runs.length - 1]
    if (last && last.match === match) last.text += text[j]
    else runs.push({ text: text[j]!, match })
  }
  return runs
}
