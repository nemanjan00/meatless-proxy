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
      ['mp/{employee}{slug}', /follow \{employee\}/],
      ['mp/{employee}x{slug}', /follow \{employee\}/],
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
    expect(effectiveBranchPattern('mp/{slug}')).toBe(DEFAULT_BRANCH_PATTERN)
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
    expect(branchOwnedBy('mp/{slug}', 'ana', 'mp/x')).toBe(false)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, 'a.*', 'mp/a.*/x')).toBe(false)
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, '', 'mp//x')).toBe(false)
  })

  it('takes a dash after the employee, and gives such a branch to the longest key that matches', () => {
    // Some CI makes a hostname from the branch: feature/ana-fix-login becomes ana-fix-login.example.dev.
    const p = 'feature/{employee}-{slug}'
    expect(invalidBranchPattern(p)).toBeNull()
    expect(branchFromPattern(p, 'ana', 'eng-12-fix-login')).toBe('feature/ana-eng-12-fix-login')
    const keys = ['ana', 'ana-b', 'bo']
    expect(branchOwnedBy(p, 'ana', 'feature/ana-eng-12-fix', keys)).toBe(true)
    // ana-b's branch is never ana's, though ana's key matches it too.
    expect(branchOwnedBy(p, 'ana', 'feature/ana-b-fix', keys)).toBe(false)
    expect(branchOwnedBy(p, 'ana-b', 'feature/ana-b-fix', keys)).toBe(true)
    expect(branchOwnedBy(p, 'bo', 'feature/ana-fix', keys)).toBe(false)
    // Without the other keys, whose it is can't be proven: no one's.
    expect(branchOwnedBy(p, 'ana', 'feature/ana-eng-12-fix')).toBe(false)
    // Patterns without a dash don't need them.
    expect(branchOwnedBy(DEFAULT_BRANCH_PATTERN, 'ana', 'mp/ana/x')).toBe(true)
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
