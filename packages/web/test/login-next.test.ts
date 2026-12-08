import { describe, expect, it } from 'vitest'
import { safeNext } from '../src/pages/login.tsx'

describe('where the login page goes after signing in', () => {
  it('a local page, or a hand-off route, never anything that normalizes elsewhere', () => {
    expect(safeNext('/chat/chn_1')).toBe('/chat/chn_1')
    expect(safeNext('/auth/handoff/preview?x=1')).toBe('/auth/handoff/preview?x=1')
    expect(safeNext('//evil.example.com')).toBe('/')
    expect(safeNext('/auth/login?token=x')).toBe('/')
    expect(safeNext('/auth/handoff/../login?token=x')).toBe('/')
    expect(safeNext('/auth/handoff/%2e%2e/login?token=x')).toBe('/')
  })
})
