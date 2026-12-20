import { ValidationError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { mapPgError } from '../src/index.ts'
import {
  Params,
  aggregateSql,
  conditionSql,
  ident,
  jsonText,
  likePattern,
  orderSql,
  pageSql,
  toAggregateRow,
  whereSql,
} from '../src/sql.ts'

describe('sql builder', () => {
  it('quotes identifiers', () => {
    expect(ident('public')).toBe('"public"')
    expect(ident('a"b')).toBe('"a""b"')
    expect(() => ident('')).toThrow(ValidationError)
  })

  it('builds aggregates with every name and value bound as a parameter', () => {
    const p = new Params()
    const q = { groupBy: ['who"; drop', { field: 'at', prefix: 10 }], sum: ['steps'], max: ['at'], distinct: ['sid'] }
    const sql = aggregateSql('"t"', 'visit', q, p)
    expect(sql).not.toContain('drop')
    expect(sql).toContain('group by 1, 2')
    expect(p.values).toContain(10)
    expect(aggregateSql('"t"', 'visit', {}, new Params())).toContain('having count(*) > 0')
    expect(() => aggregateSql('"t"', 'visit', { groupBy: [{ field: 'at', prefix: 1.5 }] }, new Params())).toThrow(ValidationError)
    expect(toAggregateRow(q, { g0: 'Ana', g1: null, n: '3', s0: 5, mn0: null, ms0: '2026-05-01', d0: '2' })).toEqual({
      group: ['Ana', null],
      count: 3,
      sum: { steps: 5 },
      max: { at: '2026-05-01' },
      distinct: { sid: 2 },
    })
    expect(toAggregateRow({ max: ['n'] }, { n: '1', mn0: 4, ms0: 'z' }).max).toEqual({ n: 4 })
  })

  it('escapes like patterns', () => {
    expect(likePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%')
  })

  it('binds values as parameters, never inline', () => {
    const p = new Params()
    const sql = whereSql('person', { name: "O'Brien; drop table x" }, p, 'txt')
    expect(sql).not.toContain('Brien')
    expect(p.values).toEqual([
      'person',
      ['name'],
      JSON.stringify("O'Brien; drop table x"),
      JSON.stringify({ name: "O'Brien; drop table x" }),
      '%txt%',
    ])
  })

  it('adds a containment test the GIN index can use to equality on plain values, and only there', () => {
    const p = new Params()
    expect(conditionSql({ field: 'parent.sessionId', op: 'eq', value: 'ses_1' }, p)).toBe(
      '(r.data @> $3::jsonb and coalesce(r.data #> $1::text[] = $2::jsonb, false))',
    )
    expect(p.values[2]).toBe(JSON.stringify({ parent: { sessionId: 'ses_1' } }))
    for (const c of [
      { field: 'tags', op: 'eq', value: ['a'] },
      { field: 'meta', op: 'eq', value: { a: 1 } },
      { field: 'note', op: 'eq', value: null },
      { field: 'items.0', op: 'eq', value: 'x' },
      { field: 'createdAt', op: 'eq', value: '2026-01-01T00:00:00.000Z' },
    ] as const)
      expect(conditionSql(c as any, new Params())).not.toContain('@>')
  })

  it('uses plain columns for text equality on top-level fields', () => {
    const p = new Params()
    expect(conditionSql({ field: 'id', op: 'eq', value: 'x' }, p)).toBe('r.id = $1')
    expect(conditionSql({ field: 'key', op: 'eq', value: null }, p)).toBe('r.key is null')
  })

  it('orders with an id tiebreaker and validates paging', () => {
    expect(orderSql(undefined, new Params())).toBe('r.created_at asc, r.id collate "C" asc')
    expect(orderSql({ field: 'id', dir: 'desc' }, new Params())).toBe('r.id collate "C" desc')
    expect(pageSql({ limit: 5, offset: 10 }, new Params())).toBe(' limit $1 offset $2')
    expect(() => pageSql({ limit: 1.5 }, new Params())).toThrow(ValidationError)
    expect(() => conditionSql({ field: 'a', op: 'in', value: 'x' as any }, new Params())).toThrow(ValidationError)
    expect(() => conditionSql({ field: 'a', op: 'gt', value: true as any }, new Params())).toThrow(ValidationError)
  })

  it('maps driver errors to typed errors', () => {
    const err = (code: string, message = 'boom') => Object.assign(new Error(message), { code })
    expect((mapPgError(err('23505')) as Error).name).toBe('ConflictError')
    expect((mapPgError(err('23503', 'insert or update on table violates foreign key')) as Error).name).toBe('NotFoundError')
    expect((mapPgError(err('23503', 'update or delete on table violates foreign key')) as Error).name).toBe('ConflictError')
    expect((mapPgError(err('22P05')) as Error).name).toBe('ValidationError')
    expect((mapPgError(err('ECONNREFUSED')) as Error).name).toBe('UnavailableError')
    const plain = new Error('other')
    expect(mapPgError(plain)).toBe(plain)
  })
})

describe('jsonText', () => {
  it('turns a NUL into U+FFFD and leaves an escaped backslash before u0000 alone', () => {
    expect(JSON.parse(jsonText({ a: 'x\u0000y\u0000' }))).toEqual({ a: 'x\ufffdy\ufffd' })
    expect(JSON.parse(jsonText({ a: 'back\\u0000', b: 'two\\\u0000' }))).toEqual({ a: 'back\\u0000', b: 'two\\\ufffd' })
    expect(jsonText(undefined)).toBeUndefined()
  })

  it('turns half a surrogate pair into U+FFFD, keeps whole pairs and an escaped backslash before ud83d', () => {
    const cut = '🚀'.slice(0, 1)
    expect(JSON.parse(jsonText({ a: `x${cut}`, b: `${'🚀'.slice(1)}y`, [cut]: '🚀' }))).toEqual({
      a: 'x\ufffd',
      b: '\ufffdy',
      '\ufffd': '🚀',
    })
    expect(JSON.parse(jsonText({ a: 'back\\ud83d' }))).toEqual({ a: 'back\\ud83d' })
  })
})
