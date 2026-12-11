import { describe, expect, it } from 'vitest'
import { pageKey } from '../src/components/app-shell.tsx'

describe('pageKey', () => {
  it('keeps chat mounted across its channels and threads, and gives every other path a fresh page', () => {
    expect(pageKey('/chat')).toBe('/chat')
    expect(pageKey('/chat/chn_a')).toBe('/chat')
    expect(pageKey('/chat/chn_b/msg_1')).toBe('/chat')
    expect(pageKey('/chatter')).toBe('/chatter')
    expect(pageKey('/sessions/ses_a')).toBe('/sessions/ses_a')
    expect(pageKey('/sessions/ses_b')).toBe('/sessions/ses_b')
  })
})
