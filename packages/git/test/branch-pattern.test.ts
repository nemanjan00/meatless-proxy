import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BRANCH_PATTERN,
  DOCKER_SAFE_BRANCH_PATTERN,
  assertPushAllowed,
  branchFromPattern,
  branchOwnedBy,
  branchPatternGlob,
  effectiveBranchPattern,
  invalidBranchPattern,
} from '../src/index.ts'

describe('branch patterns', () => {
  it('accepts the default, the docker-safe preset and other unambiguous patterns', () => {
    for (const p of [
      DEFAULT_BRANCH_PATTERN,
      DOCKER_SAFE_BRANCH_PATTERN,
      'ai/{employee}/{slug}',
      '{employee}.{slug}',
      'bot_{employee}_{slug}-wip',
    ])
      expect(invalidBranchPattern(p), p).toBeNull()
    expect(branchFromPattern(DEFAULT_BRANCH_PATTERN, 'ana', 'fix-login')).toBe('mp/ana/fix-login')
    expect(branchFromPattern(DOCKER_SAFE_BRANCH_PATTERN, 'ana', 'fix-login')).toBe('mp-ana_fix-login')
    // A docker tag: [A-Za-z0-9_][A-Za-z0-9_.-]{0,127}.
    expect(branchFromPattern(DOCKER_SAFE_BRANCH_PATTERN, 'ana', 'fix-login')).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/)
  })

  it('refuses patterns that lose whose a branch is, or make invalid refs', () => {
    const bad: [unknown, RegExp][] = [
      ['', /non-empty/],
      [42, /non-empty/],
      ['mp/{slug}', /\{employee\} exactly once/],
      ['mp/{employee}', /\{slug\} exactly once/],
      ['{employee}/{employee}/{slug}', /exactly once/],
      ['{slug}/{employee}/x', /before \{slug\}/],
      // A dash after the employee: `mp-ana-b-x` could be ana's or ana-b's.
      ['mp-{employee}-{slug}', /follow \{employee\}/],
      ['mp/{employee}{slug}', /follow \{employee\}/],
      ['mp/{user}/{employee}/{slug}', /only the placeholders/],
      ['mp {employee}/{slug}', /only letters/],
      ['mp:{employee}/{slug}', /only letters/],
      ['mp/{employee}/{slug}.lock', /valid git branch/],
      ['/{employee}/{slug}', /valid git branch/],
      ['mp//{employee}/{slug}', /valid git branch/],
      ['mp/{employee}/{slug}/', /valid git branch/],
      [' mp/{employee}/{slug}', /spaces/],
    ]
    for (const [p, why] of bad) expect(invalidBranchPattern(p), String(p)).toMatch(why)
    expect(() => branchFromPattern('mp/{slug}', 'ana', 'x')).toThrow(/employee/)
  })

  it('falls back to the default for a missing or invalid pattern', () => {
    expect(effectiveBranchPattern(undefined)).toBe(DEFAULT_BRANCH_PATTERN)
    expect(effectiveBranchPattern('mp-{employee}-{slug}')).toBe(DEFAULT_BRANCH_PATTERN)
    expect(effectiveBranchPattern(DOCKER_SAFE_BRANCH_PATTERN)).toBe(DOCKER_SAFE_BRANCH_PATTERN)
  })

  it('proves ownership from the name alone', () => {
    const p = DOCKER_SAFE_BRANCH_PATTERN
    expect(branchOwnedBy(p, 'ana', 'mp-ana_fix-login')).toBe(true)
    expect(branchOwnedBy(p, 'ana', 'refs/heads/mp-ana_fix-login')).toBe(true)
    // Another employee whose name starts the same.
    expect(branchOwnedBy(p, 'ana', 'mp-ana-b_fix-login')).toBe(false)
    expect(branchOwnedBy(p, 'ana-b', 'mp-ana-b_fix-login')).toBe(true)
    expect(branchOwnedBy(p, 'ana-b', 'mp-ana_b_x')).toBe(false)
    expect(branchOwnedBy(p, 'ana', 'mp-ana_')).toBe(false)
    expect(branchOwnedBy(p, 'ana', 'mp-bo_fix')).toBe(false)
    expect(branchOwnedBy(p, 'ana', 'main')).toBe(false)
    expect(branchOwnedBy(p, 'ana', 'mp-ana_x:main')).toBe(false)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, 'ana', 'mp/ana/fix-login')).toBe(true)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, 'ana', 'mp/bo/fix-login')).toBe(false)
    // Never for an invalid pattern or a key that isn't a slug.
    expect(branchOwnedBy('mp-{employee}-{slug}', 'ana', 'mp-ana-x')).toBe(false)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, 'a.*', 'mp/a.*/x')).toBe(false)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, '', 'mp//x')).toBe(false)
  })

  it('the glob for the git layer still refuses protected branches and others', () => {
    const glob = branchPatternGlob(DOCKER_SAFE_BRANCH_PATTERN, 'ana')
    const policy = { allow: [glob], protected: ['main', 'release/**', 'mp-ana_release'] }
    expect(() => assertPushAllowed('mp-ana_fix', policy)).not.toThrow()
    expect(() => assertPushAllowed('mp-bo_fix', policy)).toThrow(/not allowed/)
    expect(() => assertPushAllowed('mp-ana_release', policy)).toThrow(/protected/)
    expect(() => assertPushAllowed('main', { ...policy, allow: ['**'] })).toThrow(/protected/)
  })
})
