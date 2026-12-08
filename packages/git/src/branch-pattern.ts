import { isValidBranchName } from './types.ts'

/**
 * Branch names per project (docs/spec.md#branches): a pattern with the placeholders `{employee}` (the employee's key)
 * and `{slug}` (the session's slug). Ownership has to stay provable from the name alone, so a pattern must name the
 * employee, before the slug, followed by a character an employee key never has (`/`, `_` or `.`): employee keys are
 * slugs (`[a-z0-9-]`), so the employee in a branch name is never ambiguous, whatever else the pattern says.
 */

/** The default: `mp/<employee>/<slug>`. */
export const DEFAULT_BRANCH_PATTERN = 'mp/{employee}/{slug}'

/** A pattern whose names are valid docker tags too (`[A-Za-z0-9_.-]`, no `/`): some CI tags images with the branch. */
export const DOCKER_SAFE_BRANCH_PATTERN = 'mp-{employee}_{slug}'

/** The characters a pattern's literal text may have. */
const LITERAL = /^[A-Za-z0-9._/-]*$/
/** What an employee key and a session slug are made of (slugify in @mp/directory and @mp/sessions). */
const KEY_CHARS = /[a-z0-9-]/
/** A slug as it appears in an own branch: a session slug, or a name the employee chose for another branch of its own. */
const SLUG_RE = '[A-Za-z0-9][A-Za-z0-9._/-]*'
/** Sample values a pattern is checked with: a short key and slug, and long ones. */
const SAMPLES: [string, string][] = [
  ['ana', 'fix-login'],
  ['a', 's'],
  ['employee-with-a-long-name', 'a-session-slug-of-sixty-characters-which-is-the-longest-slug'],
]

const parts = (pattern: string) => pattern.split(/(\{employee\}|\{slug\})/)

/** Why a branch pattern is unusable, or null when it is fine. */
export function invalidBranchPattern(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || !pattern.trim()) return 'branchPattern must be a non-empty string'
  if (pattern !== pattern.trim()) return 'branchPattern must not start or end with spaces'
  if (pattern.length > 100) return 'branchPattern must be at most 100 characters'
  const ps = parts(pattern)
  const emp = ps.filter((p) => p === '{employee}').length
  const slug = ps.filter((p) => p === '{slug}').length
  if (emp !== 1) return 'branchPattern must contain {employee} exactly once: a branch must say whose it is'
  if (slug !== 1) return 'branchPattern must contain {slug} exactly once: every session needs a branch of its own'
  const literals = ps.filter((p) => p !== '{employee}' && p !== '{slug}')
  if (literals.some((l) => /[{}]/.test(l))) return 'branchPattern knows only the placeholders {employee} and {slug}'
  if (!literals.every((l) => LITERAL.test(l)))
    return 'branchPattern may use only letters, digits, and . _ / - besides its placeholders'
  const ei = ps.indexOf('{employee}')
  if (ei > ps.indexOf('{slug}')) return 'branchPattern must have {employee} before {slug}'
  const next = ps[ei + 1]!.charAt(0)
  if (!next || KEY_CHARS.test(next))
    return 'branchPattern must follow {employee} with /, _ or . (a character no employee name has), so whose a branch is stays clear'
  for (const [e, s] of SAMPLES) {
    const name = fill(pattern, e, s)
    if (!isValidBranchName(name)) return `branchPattern doesn't make a valid git branch name (e.g. ${JSON.stringify(name)})`
  }
  return null
}

const fill = (pattern: string, employee: string, slug: string) => pattern.replace('{employee}', employee).replace('{slug}', slug)

/** The pattern to use: the project's when it is valid, else the default. */
export function effectiveBranchPattern(pattern: unknown): string {
  return typeof pattern === 'string' && !invalidBranchPattern(pattern) ? pattern : DEFAULT_BRANCH_PATTERN
}

/** A session's branch from a pattern. Throws on an invalid pattern. */
export function branchFromPattern(pattern: string, employee: string, slug: string): string {
  const bad = invalidBranchPattern(pattern)
  if (bad) throw new Error(bad)
  return fill(pattern, employee, slug)
}

const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\/-]/g, '\\$&')

/**
 * Whether a branch is one of the employee's own under a pattern: the pattern's text, the employee's key exactly,
 * and any slug. Never true for an invalid pattern.
 */
export function branchOwnedBy(pattern: string, employee: string, branch: string): boolean {
  if (invalidBranchPattern(pattern) || !employee || !/^[a-z0-9-]+$/.test(employee)) return false
  const name = branch.replace(/^refs\/heads\//, '')
  if (!isValidBranchName(name)) return false
  const re = parts(pattern)
    .map((p) => (p === '{employee}' ? escapeRe(employee) : p === '{slug}' ? SLUG_RE : escapeRe(p)))
    .join('')
  return new RegExp(`^${re}$`).test(name)
}

/** The push-policy glob for an employee's own branches under a pattern (`mp/ana/**`), for the git layer's own check. */
export function branchPatternGlob(pattern: string, employee: string): string {
  return pattern.replace('{employee}', employee).replace('{slug}', '**')
}
