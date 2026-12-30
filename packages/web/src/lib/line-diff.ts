export interface DiffLine {
  op: 'same' | 'add' | 'remove'
  text: string
}

/** Texts with more line pairs than this (after the parts they share) are shown as all removed, then all added. */
const MAX_PAIRS = 1_000_000

/** The lines `to` keeps, adds and removes against `from` (their longest common subsequence). */
export function lineDiff(from: string, to: string): DiffLine[] {
  const a = from.split('\n')
  const b = to.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  const line = (op: DiffLine['op']) => (text: string) => ({ op, text })
  const middle: DiffLine[] = []
  if (x.length * y.length > MAX_PAIRS) middle.push(...x.map(line('remove')), ...y.map(line('add')))
  else {
    // common[i][j]: how many lines x from i and y from j have in common, in order.
    const common = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0))
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        common[i]![j] = x[i] === y[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push({ op: 'same', text: x[i]! })
        i++
        j++
      } else if (j >= y.length || (i < x.length && common[i + 1]![j]! >= common[i]![j + 1]!)) {
        middle.push({ op: 'remove', text: x[i++]! })
      } else middle.push({ op: 'add', text: y[j++]! })
    }
  }
  return [...a.slice(0, head).map(line('same')), ...middle, ...a.slice(a.length - tail).map(line('same'))]
}
