import { describe, expect, it } from 'vitest'
import { fuzzyMatch, fuzzyMatchFields, fuzzyMatchTerms, highlightRuns } from '../src/lib/fuzzy.ts'

const rank = (query: string, texts: string[]) =>
  texts
    .map((t) => ({ t, m: fuzzyMatch(query, t) }))
    .filter((x) => x.m)
    .sort((a, b) => b.m!.score - a.m!.score)
    .map((x) => x.t)

describe('fuzzyMatch', () => {
  it('matches a subsequence and returns the matched positions', () => {
    const m = fuzzyMatch('bilapi', 'billing-api')
    expect(m).not.toBeNull()
    expect(m!.positions.map((p) => 'billing-api'[p]).join('')).toBe('bilapi')
    expect(m!.positions).toEqual([0, 1, 2, 8, 9, 10])
  })

  it('refuses when the characters are missing or out of order', () => {
    expect(fuzzyMatch('xyz', 'billing-api')).toBeNull()
    expect(fuzzyMatch('ipa', 'api')).toBeNull()
    expect(fuzzyMatch('billing-api-v2', 'billing-api')).toBeNull()
    expect(fuzzyMatch('a', '')).toBeNull()
  })

  it('an empty query matches anything with score 0', () => {
    expect(fuzzyMatch('', 'anything')).toEqual({ score: 0, positions: [] })
    expect(fuzzyMatch('   ', 'anything')).toEqual({ score: 0, positions: [] })
  })

  it('ignores case for lower case queries, and matches case once the query has a capital (smart case)', () => {
    expect(fuzzyMatch('api', 'Billing API')).not.toBeNull()
    expect(fuzzyMatch('API', 'billing api')).toBeNull()
    expect(fuzzyMatch('API', 'Billing API')).not.toBeNull()
  })

  it('ranks word starts and runs above scattered matches', () => {
    expect(rank('bilapi', ['bill-collector-pipeline-api', 'billing-api', 'mobile-client'])).toEqual([
      'billing-api',
      'bill-collector-pipeline-api',
    ])
    expect(rank('ci', ['ci-runners', 'checkout-ui', 'icons'])[0]).toBe('ci-runners')
    expect(rank('ss', ['session-store', 'class'])[0]).toBe('session-store')
  })

  it('finds the best placement, not the first one', () => {
    // A greedy match would take the first "a" in "ab-framework"; the best one is the word start of "api".
    const m = fuzzyMatch('api', 'ab-framework-api')!
    expect(m.positions).toEqual([13, 14, 15])
  })

  it('gives camelCase humps a bonus', () => {
    expect(fuzzyMatch('ba', 'billingApi')!.score).toBeGreaterThan(fuzzyMatch('ba', 'billingxapi')!.score)
  })
})

describe('fuzzyMatchTerms', () => {
  it('needs every space-separated term, in any order', () => {
    expect(fuzzyMatchTerms('api bil', 'billing-api')).not.toBeNull()
    expect(fuzzyMatchTerms('api xyz', 'billing-api')).toBeNull()
    expect(fuzzyMatchTerms('api bil', 'billing-api')!.positions).toEqual([0, 1, 2, 8, 9, 10])
  })
})

describe('fuzzyMatchFields', () => {
  const fields = (name: string, description = '', repo = '') => [
    { name: 'name', text: name },
    { name: 'repo', text: repo, weight: 0.8 },
    { name: 'description', text: description, weight: 0.5 },
  ]

  it('a name match beats the same match in a description', () => {
    const byName = fuzzyMatchFields('ledger', fields('Ledger Sync'))!
    const byDescription = fuzzyMatchFields('ledger', fields('Receipts', 'Writes to the ledger.'))!
    expect(byName.score).toBeGreaterThan(byDescription.score)
    expect(byName.best).toBe('name')
    expect(byDescription.best).toBe('description')
    expect(byDescription.positions.description).toHaveLength(6)
  })

  it('lets each term match a different field', () => {
    const m = fuzzyMatchFields('dns infra', fields('DNS', '', 'acme/platform/infra/dns'))!
    expect(m).not.toBeNull()
    expect(Object.keys(m.positions).sort()).toEqual(['name', 'repo'])
    expect(fuzzyMatchFields('dns nowhere', fields('DNS', '', 'acme/platform/infra/dns'))).toBeNull()
  })

  it('skips empty fields', () => {
    expect(fuzzyMatchFields('x', fields('', '', ''))).toBeNull()
  })
})

describe('highlightRuns', () => {
  it('splits a text into matched and unmatched runs', () => {
    expect(highlightRuns('billing-api', [0, 1, 2, 8, 9, 10])).toEqual([
      { text: 'bil', match: true },
      { text: 'ling-', match: false },
      { text: 'api', match: true },
    ])
    expect(highlightRuns('abc', [])).toEqual([{ text: 'abc', match: false }])
    expect(highlightRuns('', [])).toEqual([])
  })
})
