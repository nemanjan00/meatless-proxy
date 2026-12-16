import { type LogLine, memoryLogger } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { waitForDatabase } from '../src/wait-for-database.ts'

const failing = (code: string) => Object.assign(new Error(`failed: ${code}`), { code })

/** A pool whose first queries fail with these errors, then answer. */
const pool = (errors: Error[]) => {
  let calls = 0
  return {
    get calls() {
      return calls
    },
    async query() {
      const e = errors[calls++]
      if (e) throw e
      return { rows: [{ '?column?': 1 }] }
    },
  }
}

const clock = () => {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => void (t += ms) }
}

describe('waitForDatabase', () => {
  it('waits out a database that is restarting or not resolvable yet', async () => {
    const lines: LogLine[] = []
    const p = pool([failing('ENOTFOUND'), failing('ECONNREFUSED'), failing('57P03')])
    await waitForDatabase(p, memoryLogger(lines), clock())
    expect(p.calls).toBe(4)
    expect(lines.filter((l) => l.level === 'warn')).toHaveLength(1)
    expect(lines.find((l) => l.msg === 'database reachable')?.fields).toMatchObject({ attempts: 4 })
  })

  it('fails at once on an error waiting won’t fix', async () => {
    const p = pool([failing('28P01')])
    await expect(waitForDatabase(p, memoryLogger([]), clock())).rejects.toThrow('failed: 28P01')
    expect(p.calls).toBe(1)
  })

  it('gives up after its timeout with the last error', async () => {
    const p = pool(Array.from({ length: 100 }, () => failing('ENOTFOUND')))
    await expect(waitForDatabase(p, memoryLogger([]), { ...clock(), timeoutMs: 10_000, intervalMs: 2_000 })).rejects.toThrow(
      'ENOTFOUND',
    )
    expect(p.calls).toBe(6)
  })
})
