import { ARTIFACT_RUNTIME_LIMITS } from '@mp/api'
import { describe, expect, it } from 'vitest'
import { bridgeError, createRateLimiter, parseBridgeRequest } from '../src/lib/artifact-bridge.ts'

const msg = (op: string, args?: unknown, extra: Record<string, unknown> = {}) => ({ vegan: 1, id: 'r1', op, args, ...extra })

describe('parseBridgeRequest', () => {
  it('accepts well-formed requests of every kind', () => {
    const good: [string, unknown][] = [
      ['hello', undefined],
      ['db.get', { collection: 'submissions', id: 'con_1' }],
      [
        'db.query',
        { collection: 'cells', where: { team: 'billing', n: { $gt: 3 } }, orderBy: { field: 'n', dir: 'desc' }, limit: 50 },
      ],
      ['db.query', { collection: 'cells', since: '2026-01-01T00:00:00Z', after: 'cursor-1' }],
      ['db.set', { collection: 'submissions', value: { name: 'Ana' } }],
      ['db.set', { collection: 'submissions', id: 'con_1', value: { name: 'Ana' }, ifVersion: 2 }],
      ['db.update', { collection: 'cells', id: 'r1.qty', patch: { v: 3 } }],
      ['db.delete', { collection: 'cells', id: 'r1.qty' }],
      ['viewer.set', { key: 'draft', value: { text: 'lunch anyone?' } }],
      ['viewer.get', { key: 'draft' }],
      ['viewer.keys', {}],
      ['files.upload', { name: 'notes.txt', type: 'text/plain', base64: 'aGk=' }],
      ['files.get', { id: 'upl_1' }],
      ['ask.create', { question: 'Which week works best?' }],
      ['ask.list', undefined],
    ]
    for (const [op, args] of good) {
      const r = parseBridgeRequest(msg(op, args))
      expect(r, op).toMatchObject({ ok: true, req: { id: 'r1', rpc: { op } } })
    }
  })

  it('takes a snapshot answer for the host itself', () => {
    expect(parseBridgeRequest(msg('hot.snapshot', { data: { step: 2 } }))).toEqual({
      ok: true,
      req: { id: 'r1', snapshot: { data: { step: 2 } } },
    })
  })

  it('ignores what is not a bridge message', () => {
    for (const m of [null, 'hello', [], { op: 'hello', id: 'r1' }, { vegan: 2, op: 'hello', id: 'r1' }])
      expect(parseBridgeRequest(m).ok).toBe(false)
  })

  it('refuses bad ids, unknown ops and bad args, answering the id when there is one', () => {
    expect(parseBridgeRequest(msg('hello', undefined, { id: '' })).ok).toBe(false)
    expect(parseBridgeRequest(msg('hello', undefined, { id: 'x'.repeat(65) })).ok).toBe(false)
    expect(parseBridgeRequest(msg('hello', undefined, { id: 'a b' })).ok).toBe(false)
    expect(parseBridgeRequest(msg('db.drop', {}))).toMatchObject({
      ok: false,
      id: 'r1',
      error: expect.stringMatching(/unknown op/),
    })
    expect(parseBridgeRequest(msg('db.get', [1, 2]))).toMatchObject({ ok: false, id: 'r1' })
    const bad: [string, unknown][] = [
      ['db.get', { collection: '_submissions', id: 'x' }],
      ['db.get', { collection: 'a/b', id: 'x' }],
      ['db.get', { collection: 'ok' }],
      ['db.set', { collection: 'ok', value: [1] }],
      ['db.set', { collection: 'ok', value: 'text' }],
      ['db.set', { collection: 'ok', value: {}, ifVersion: -1 }],
      ['db.update', { collection: 'ok', id: 'x' }],
      ['db.query', { collection: 'ok', where: { 'a b': 1 } }],
      ['db.query', { collection: 'ok', where: { n: { $where: 'x' } } }],
      ['db.query', { collection: 'ok', orderBy: { field: 'n', dir: 'sideways' } }],
      ['db.query', { collection: 'ok', limit: 0 }],
      ['db.query', { collection: 'ok', limit: 10_000 }],
      ['db.query', { collection: 'ok', since: 'yesterday-ish' }],
      ['viewer.set', { key: 'k' }],
      ['files.upload', { name: 'a.txt', type: 'text/plain', base64: 'not base64!' }],
      ['ask.create', { question: '' }],
      ['ask.create', { question: 'x'.repeat(ARTIFACT_RUNTIME_LIMITS.questionChars + 1) }],
    ]
    for (const [op, args] of bad)
      expect(parseBridgeRequest(msg(op, args)), `${op} ${JSON.stringify(args)}`).toMatchObject({ ok: false })
  })

  it('refuses oversized documents and files before they leave the page', () => {
    const big = { text: 'x'.repeat(ARTIFACT_RUNTIME_LIMITS.docBytes) }
    expect(parseBridgeRequest(msg('db.set', { collection: 'ok', value: big }))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/over/),
    })
    expect(parseBridgeRequest(msg('viewer.set', { key: 'k', value: big })).ok).toBe(false)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(parseBridgeRequest(msg('db.set', { collection: 'ok', value: cyclic })).ok).toBe(false)
    const file = 'A'.repeat(Math.ceil((ARTIFACT_RUNTIME_LIMITS.fileBytes * 4) / 3) + 8)
    expect(parseBridgeRequest(msg('files.upload', { name: 'big.bin', type: 'application/octet-stream', base64: file })).ok).toBe(
      false,
    )
  })
})

describe('the bridge rate limiter', () => {
  it('allows a budget per window, writes a smaller one, and recovers', () => {
    let t = 0
    const lim = createRateLimiter({ requests: 5, writes: 2, windowMs: 1000 }, () => t)
    expect(lim.take('db.set')).toBe(true)
    expect(lim.take('db.set')).toBe(true)
    expect(lim.take('db.set')).toBe(false)
    expect(lim.take('db.get')).toBe(true)
    expect(lim.take('db.get')).toBe(true)
    expect(lim.take('db.get')).toBe(true)
    expect(lim.take('db.get')).toBe(false)
    t = 1001
    expect(lim.take('db.set')).toBe(true)
  })
})

describe('bridgeError', () => {
  it('keeps the API error code and message', () => {
    expect(bridgeError(Object.assign(new Error('the document changed'), { code: 'conflict' }))).toEqual({
      code: 'conflict',
      message: 'the document changed',
    })
    expect(bridgeError('boom')).toEqual({ code: 'error', message: 'boom' })
  })
})

describe('whiteboard calls over the bridge', () => {
  it('passes board calls of the right shape and size, refuses the rest', () => {
    for (const [op, args] of [
      ['board.open', { session: 's_1' }],
      [
        'board.push',
        {
          session: 's_1',
          put: [{ id: 'shape:a', typeName: 'shape' }],
          patch: [{ id: 'shape:a', set: { x: 1 } }],
          remove: ['shape:b'],
        },
      ],
      ['board.pull', { since: 3, epoch: 'e1', wait: 20000 }],
      ['board.presence', { session: 's_1', cursor: { x: 1, y: 2 }, selection: ['shape:a'] }],
      ['board.ask', { text: 'Group these?', selection: ['a', 'b'] }],
      ['board.undo', { change: 'chg_1' }],
    ] as const)
      expect(parseBridgeRequest(msg(op, args)).ok, op).toBe(true)
    for (const [op, args, why] of [
      ['board.push', { put: [] }, /session/],
      ['board.push', { session: 's_1', put: 'x' }, /put is a list/],
      ['board.push', { session: 's_1', put: [{ big: 'x'.repeat(5 * 1024 * 1024) }] }, /at most/],
      ['board.pull', { wait: 60_000 }, /wait/],
      ['board.ask', { text: 'x'.repeat(ARTIFACT_RUNTIME_LIMITS.questionChars + 1) }, /text/],
      ['board.presence', { session: 'bad id!' }, /characters/],
    ] as const) {
      const r = parseBridgeRequest(msg(op, args))
      expect(r.ok, op).toBe(false)
      if (!r.ok) expect(r.error).toMatch(why)
    }
  })

  it('has a budget of its own: a busy board doesn’t starve the page’s other calls', () => {
    let t = 0
    const limiter = createRateLimiter({ requests: 2, writes: 1, windowMs: 1000 }, () => t, {
      requests: 5,
      writes: 3,
      windowMs: 1000,
    })
    for (let i = 0; i < 5; i++) expect(limiter.take('board.presence')).toBe(true)
    expect(limiter.take('board.presence')).toBe(false)
    expect(limiter.take('db.get')).toBe(true)
    t = 2000
    for (let i = 0; i < 3; i++) expect(limiter.take('board.push')).toBe(true)
    expect(limiter.take('board.push')).toBe(false)
    expect(limiter.take('board.pull')).toBe(true)
  })
})
