import { describe, expect, it } from 'vitest'
import { createCaptureQueue } from '../src/index.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('capture queue', () => {
  it('debounces per key: a burst of changes runs once, with the newest job', async () => {
    const ran: [string, number][] = []
    const q = createCaptureQueue<number>({ debounceMs: 30, run: async (k, j) => void ran.push([k, j]) })
    q.enqueue('a', 1)
    q.enqueue('a', 2)
    await wait(10)
    q.enqueue('a', 3)
    q.enqueue('b', 1)
    await q.idle()
    expect(ran.sort()).toEqual([
      ['a', 3],
      ['b', 1],
    ])
  })

  it('merges a waiting job with a newer one when asked to', async () => {
    const ran: string[] = []
    const q = createCaptureQueue<{ onlyIfMissing: boolean }>({
      debounceMs: 10,
      merge: (a, b) => ({ onlyIfMissing: a.onlyIfMissing && b.onlyIfMissing }),
      run: async (k, j) => void ran.push(`${k}:${j.onlyIfMissing}`),
    })
    q.enqueue('app', { onlyIfMissing: false })
    q.enqueue('app', { onlyIfMissing: true })
    await q.idle()
    expect(ran).toEqual(['app:false'])
  })

  it('runs at most `concurrency` at once, and a key never twice at once', async () => {
    let now = 0
    let most = 0
    const perKey = new Map<string, number>()
    let overlap = false
    const q = createCaptureQueue<number>({
      debounceMs: 0,
      concurrency: 2,
      run: async (k) => {
        now++
        most = Math.max(most, now)
        perKey.set(k, (perKey.get(k) ?? 0) + 1)
        if (perKey.get(k)! > 1) overlap = true
        await wait(20)
        perKey.set(k, perKey.get(k)! - 1)
        now--
      },
    })
    for (const k of ['a', 'b', 'c', 'd']) q.enqueue(k, 1)
    await wait(5)
    // 'a' changes while it runs: it runs again after, not alongside.
    q.enqueue('a', 2)
    await q.idle()
    expect(most).toBe(2)
    expect(overlap).toBe(false)
  })

  it('drops what is over `maxPending`, logs failures and keeps going, and stops on close', async () => {
    const ran: string[] = []
    const q = createCaptureQueue<number>({
      debounceMs: 0,
      maxPending: 2,
      run: async (k) => {
        if (k === 'bad') throw new Error('boom')
        ran.push(k)
      },
    })
    expect(q.enqueue('bad', 1)).toBe(true)
    expect(q.enqueue('a', 1)).toBe(true)
    expect(q.enqueue('b', 1)).toBe(false)
    // A newer job for a waiting key is never "over".
    expect(q.enqueue('a', 2)).toBe(true)
    await q.idle()
    expect(ran).toEqual(['a'])

    q.enqueue('c', 1)
    q.close()
    await q.idle()
    expect(q.enqueue('d', 1)).toBe(false)
    expect(ran).toEqual(['a'])
  })
})
