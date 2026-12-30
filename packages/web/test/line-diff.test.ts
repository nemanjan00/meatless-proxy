import { describe, expect, it } from 'vitest'
import { lineDiff } from '@/lib/line-diff.ts'

const text = (from: string, to: string) =>
  lineDiff(from, to).map((l) => `${l.op === 'add' ? '+' : l.op === 'remove' ? '-' : ' '}${l.text}`)

describe('lineDiff', () => {
  it('keeps what is the same and marks the rest', () => {
    expect(text('a\nb\nc\nd', 'a\nx\nc\ny\nd')).toEqual([' a', '-b', '+x', ' c', '+y', ' d'])
    expect(text('a\nb', 'a\nb')).toEqual([' a', ' b'])
    expect(text('a\na', 'a')).toEqual([' a', '-a'])
    expect(text('a', 'a\na')).toEqual([' a', '+a'])
  })

  it('rebuilds both texts, also for texts too long to compare line by line', () => {
    const from = Array.from({ length: 1500 }, (_, i) => `old ${i}`).join('\n')
    const to = Array.from({ length: 1500 }, (_, i) => `new ${i}`).join('\n')
    for (const [a, b] of [
      [from, to],
      ['1\n2\n3\n4', '2\n5\n4\n1'],
    ] as const) {
      const d = lineDiff(a, b)
      const side = (skip: string) => d.filter((l) => l.op !== skip).map((l) => l.text)
      expect(side('add').join('\n')).toBe(a)
      expect(side('remove').join('\n')).toBe(b)
    }
  })
})
