import { DeniedError, ValidationError } from '@mp/core'
import type { DatabaseConnection } from '@mp/database'
import { databaseContract } from '@mp/database/contract'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { boundOf, COMMANDS, specOf, splitCommand } from '../src/commands.ts'
import { keyPattern, redisDatabase } from '../src/index.ts'

const ADMIN_URL = process.env.REDIS_URL
/** Letters only: digits would make it look like an id, and keys are grouped by those. */
const P = `mp-dbtest-${[...String(process.pid)].map((d) => 'abcdefghij'[Number(d)]).join('')}`
const PASSWORD = 'fake-reader-pass'
const limits = { maxRows: 100, maxBytes: 100_000, timeoutMs: 10_000 }

describe('redis commands', () => {
  it('splits a line, keeping quotes and placeholders together', () => {
    expect(splitCommand(`GET "a b" 'c"d' e\\f {{ x }} k:{{id}}`)).toEqual(['GET', 'a b', 'c"d', 'e\\f', '{{ x }}', 'k:{{id}}'])
    expect(() => splitCommand('GET "a')).toThrow(ValidationError)
  })

  it('refuses what is not on the list, whatever its case', () => {
    for (const c of ['set', 'DEL', 'eval', 'CONFIG', 'constructor', 'KEYS', 'flushall', 'GETDEL', 'GETEX', 'SORT', 'XREADGROUP'])
      expect(() => specOf([c]), c).toThrow(DeniedError)
    expect(() => specOf(['OBJECT', 'HELP'])).toThrow(DeniedError)
    expect(() => specOf(['memory', 'usage', 'k'])).not.toThrow()
  })

  it('knows how much a range reads', () => {
    expect(boundOf(COMMANDS.LRANGE!, ['LRANGE', 'k', '0', '9'])).toBe(10)
    expect(boundOf(COMMANDS.LRANGE!, ['LRANGE', 'k', '-5', '-1'])).toBe(5)
    expect(boundOf(COMMANDS.LRANGE!, ['LRANGE', 'k', '0', '-1'])).toBeUndefined()
    expect(boundOf(COMMANDS.ZRANGE!, ['ZRANGE', 'k', '0', '5', 'BYSCORE'])).toBeUndefined()
    expect(boundOf(COMMANDS.ZRANGE!, ['ZRANGE', 'k', '0', '5', 'BYSCORE', 'LIMIT', '0', '3'])).toBe(3)
    expect(boundOf(COMMANDS.XRANGE!, ['XRANGE', 'k', '-', '+', 'COUNT', '7'])).toBe(7)
  })

  it('groups keys by what they are for', () => {
    expect(keyPattern('user:123:cart')).toBe('user:*:cart')
    expect(keyPattern('session:0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('session:*')
    expect(keyPattern('config:v2')).toBe('config:v2')
  })
})

if (!ADMIN_URL) it.skip('set REDIS_URL for the Redis database tests', () => {})
else {
  const admin = new Redis(ADMIN_URL, { lazyConnect: true })
  const url = new URL(ADMIN_URL)
  url.username = P
  url.password = PASSWORD

  beforeAll(async () => {
    await admin.connect()
    // A login that may write: the adapter must hold it back.
    await admin.call('ACL', 'SETUSER', P, 'on', `>${PASSWORD}`, '~*', '+@all')
    await admin.rpush(`${P}:status:paid`, '1', '2', '3')
    await admin.rpush(`${P}:status:open`, '4', '5')
    await admin.hset(`${P}:orders`, { status: 'x', b: '2', c: '3', d: '4', e: '5' })
    await admin.zadd(`${P}:scores`, 1, 'ana', 2, 'bo')
    await admin.xadd(`${P}:log`, '1-1', 'who', 'ana')
  })
  afterAll(async () => {
    const keys = await admin.keys(`${P}:*`)
    if (keys.length) await admin.del(keys)
    await admin.call('ACL', 'DELUSER', P, `${P}-ro`, `${P}-ro0`)
    admin.disconnect()
  })

  databaseContract('redis', async () => {
    const dead = new URL(url)
    dead.port = '1'
    return {
      adapter: redisDatabase(),
      url: url.toString(),
      password: PASSWORD,
      deadUrl: dead.toString(),
      orders: { name: `${P}:orders`, field: 'status' },
      all: `HGETALL ${P}:orders`,
      byStatus: ['LRANGE', `${P}:status:{{status}}`, '0', '-1'],
      writes: [
        `DEL ${P}:orders`,
        ['hset', `${P}:orders`, 'x', 'y'],
        ['EVAL', "return redis.call('flushall')", '0'],
        'FLUSHALL',
        `RENAME ${P}:orders gone`,
        'CONFIG SET dir /tmp',
        'SCRIPT FLUSH',
        '{{status}}',
        [],
      ],
      wrong: `LLEN ${P}:orders`,
      count: () => admin.hlen(`${P}:orders`),
    }
  })

  describe('redis', () => {
    let db: DatabaseConnection
    beforeAll(() => {
      db = redisDatabase().connect(url.toString())
    })
    afterAll(() => db.close())
    const run = (query: string) => db.query({ ...limits, query })

    it('makes tables of its replies', async () => {
      expect(await run(`ZRANGE ${P}:scores 0 -1 WITHSCORES`)).toMatchObject({
        columns: [{ name: 'member' }, { name: 'score' }],
        rows: [
          ['ana', '1'],
          ['bo', '2'],
        ],
      })
      expect((await run(`XRANGE ${P}:log - +`)).rows).toEqual([['1-1', { who: 'ana' }]])
      expect((await run(`TYPE ${P}:log`)).rows).toEqual([['stream']])
      expect((await run(`SSCAN ${P}:none 0`)).rows).toEqual([[null, '0']])
      expect((await run('INFO server')).rows.map((r) => r[0])).toContain('redis_version')
    })

    it('refuses to read a huge collection whole', async () => {
      await admin.rpush(`${P}:big`, ...Array.from({ length: 10_001 }, (_, i) => String(i)))
      await expect(run(`LRANGE ${P}:big 0 -1`)).rejects.toThrow(/10001 items/)
      expect((await run(`LRANGE ${P}:big -3 -1`)).rows).toEqual([['9998'], ['9999'], ['10000']])
      await expect(run('SCAN 0 COUNT 1000000')).rejects.toThrow(/at most/)
    })

    it('tells a login that may write from one that only reads', async () => {
      expect(await db.check()).toMatchObject({ readOnly: false, warnings: [expect.stringContaining('may write')] })
      await admin.call(
        'ACL',
        'SETUSER',
        `${P}-ro`,
        'on',
        `>${PASSWORD}`,
        '~*',
        'resetchannels',
        '-@all',
        '+@read',
        '+info',
        '+ping',
        '+select',
      )
      const ro = new URL(url)
      ro.username = `${P}-ro`
      const reader = redisDatabase().connect(ro.toString())
      expect(await reader.check()).toMatchObject({ readOnly: true, warnings: [] })
      expect((await reader.query({ ...limits, query: `HLEN ${P}:orders` })).rows).toEqual([[5]])
      await reader.close()
    })

    it('never falls back to database 0 when the one it is for is refused', async () => {
      await admin.call('ACL', 'SETUSER', `${P}-ro0`, 'on', `>${PASSWORD}`, '~*', '-@all', '+@read', '+info', '+ping')
      const ro = new URL(url)
      ro.username = `${P}-ro0`
      ro.pathname = '/7'
      const reader = redisDatabase().connect(ro.toString())
      await expect(reader.query({ ...limits, query: 'DBSIZE' })).rejects.toThrow(/database 7 can't be selected/)
      await reader.close()
    })

    it('connects again after the connection was lost', async () => {
      await run('PING')
      await admin.call('CLIENT', 'KILL', 'USER', P)
      await new Promise((r) => setTimeout(r, 100))
      expect((await run('PING')).rows).toEqual([['PONG']])
    })
  })
}
