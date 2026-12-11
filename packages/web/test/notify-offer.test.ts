import { describe, expect, it } from 'vitest'
import { OFFER_SNOOZE_MS, offerOf } from '../src/components/notify-offer.tsx'

describe('offerOf', () => {
  const now = Date.parse('2026-12-11T12:00:00Z')
  it('offers push where it works and is off, the install steps on iPhone, and nothing otherwise', () => {
    expect(offerOf({ support: 'supported', subscribed: false, dismissedAt: null, now })).toBe('push')
    expect(offerOf({ support: 'ios-install', subscribed: undefined, dismissedAt: null, now })).toBe('ios-install')
    // Already on, still being looked up, blocked or unsupported: nothing.
    expect(offerOf({ support: 'supported', subscribed: true, dismissedAt: null, now })).toBeNull()
    expect(offerOf({ support: 'supported', subscribed: undefined, dismissedAt: null, now })).toBeNull()
    expect(offerOf({ support: 'denied', subscribed: false, dismissedAt: null, now })).toBeNull()
    expect(offerOf({ support: 'unsupported', subscribed: false, dismissedAt: null, now })).toBeNull()
  })

  it('stays away for two weeks after "Not now"', () => {
    expect(offerOf({ support: 'supported', subscribed: false, dismissedAt: now - 1000, now })).toBeNull()
    expect(offerOf({ support: 'ios-install', subscribed: undefined, dismissedAt: now - OFFER_SNOOZE_MS + 1, now })).toBeNull()
    expect(offerOf({ support: 'supported', subscribed: false, dismissedAt: now - OFFER_SNOOZE_MS, now })).toBe('push')
  })
})
