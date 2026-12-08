/** One line of a diff: unchanged (` `), removed (`-`) or added (`+`). */
export interface DiffLine {
  op: ' ' | '-' | '+'
  text: string
}

/** Above this many line pairs the diff is "everything replaced" instead of a line-by-line match. */
const MAX_CELLS = 4_000_000

/**
 * A line diff of `a` to `b` (longest common subsequence, after trimming the common start and end).
 * Very large inputs fall back to removing every old line and adding every new one.
 */
export function diffLines(a: string, b: string): DiffLine[] {
  const x = a === '' ? [] : a.replace(/\r\n/g, '\n').split('\n')
  const y = b === '' ? [] : b.replace(/\r\n/g, '\n').split('\n')
  let start = 0
  while (start < x.length && start < y.length && x[start] === y[start]) start++
  let endX = x.length
  let endY = y.length
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--
    endY--
  }
  const head: DiffLine[] = x.slice(0, start).map((text) => ({ op: ' ', text }))
  const tail: DiffLine[] = x.slice(endX).map((text) => ({ op: ' ', text }))
  const mx = x.slice(start, endX)
  const my = y.slice(start, endY)
  const n = mx.length
  const m = my.length
  if (n * m > MAX_CELLS) {
    return [
      ...head,
      ...mx.map((text) => ({ op: '-' as const, text })),
      ...my.map((text) => ({ op: '+' as const, text })),
      ...tail,
    ]
  }
  // lcs[i][j]: the common subsequence length of mx[i..] and my[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] = mx[i] === my[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const mid: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (mx[i] === my[j]) {
      mid.push({ op: ' ', text: mx[i]! })
      i++
      j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) mid.push({ op: '-', text: mx[i++]! })
    else mid.push({ op: '+', text: my[j++]! })
  }
  while (i < n) mid.push({ op: '-', text: mx[i++]! })
  while (j < m) mid.push({ op: '+', text: my[j++]! })
  return [...head, ...mid, ...tail]
}

/** Only the changed lines and `context` lines around them; runs of unchanged lines in between become one `…` line. */
export function compactDiff(lines: DiffLine[], context = 3): DiffLine[] {
  const keep = new Array<boolean>(lines.length).fill(false)
  lines.forEach((l, i) => {
    if (l.op === ' ') return
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true
  })
  const out: DiffLine[] = []
  let skipped = false
  lines.forEach((l, i) => {
    if (keep[i]) {
      out.push(l)
      skipped = false
    } else if (!skipped) {
      out.push({ op: ' ', text: '…' })
      skipped = true
    }
  })
  return out
}
