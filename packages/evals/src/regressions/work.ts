import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { answeredInThread, fail, pass } from '../checks.ts'
import { seedCompany } from '../seed.ts'
import type { EvalContext, Scenario } from '../types.ts'
import { noRunStuck } from './helpers.ts'

/**
 * Regressions in coding work. These run with the real git adapter (`realGit`): the project's repository is one
 * the harness hosts itself (a local project), seeded with files, so git.checkout, git.write_file, git.commit and
 * git.push work as deployed. Needs the `git` command.
 */

/** Git with no hooks, no signing and a fixed identity, whatever the machine's own config says. */
const gitArgs = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'user.name=Eval Seed',
  '-c',
  'user.email=eval-seed@example.com',
]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...gitArgs, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/**
 * Makes `project` (by id) live in a new local repository `slug` whose default branch holds `files`.
 * Returns the repository's slug.
 */
export async function seedLocalRepo(
  ctx: EvalContext,
  projectId: string,
  slug: string,
  files: Record<string, string>,
): Promise<string> {
  const s = ctx.services
  const created = await s.localRepos.create(slug, { author: { name: 'Eval Seed', email: 'eval-seed@example.com' } })
  const work = mkdtempSync(join(tmpdir(), 'mp-eval-seed-'))
  try {
    git(work, 'clone', '--quiet', s.localRepos.pathOf(slug), 'repo')
    const repo = join(work, 'repo')
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content)
    }
    git(repo, 'add', '-A')
    git(repo, 'commit', '--quiet', '-m', 'Seed the repository')
    git(repo, 'push', '--quiet', 'origin', `HEAD:${created.defaultBranch}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  await s.directory.projects.update(projectId, {
    repositories: [{ url: created.url, defaultBranch: created.defaultBranch }],
  })
  return slug
}

// ── The docs gate lets a run with committed docs finish ──────────────────────

/**
 * Live, two runs edited docs in their environment, committed them, said so, and were still blocked at the end
 * ("committed code but updated no docs") until they paused. A commit that includes docs counts.
 */
export const docsGate: Scenario = {
  name: 'docs-gate',
  description:
    'A code change committed with its docs finishes without the docs gate pausing the run; the branch is pushed, main is untouched.',
  realGit: true,
  maxSteps: 30,
  maxTokens: 1_500_000,
  timeoutMs: 600_000,
  async setup(ctx) {
    await seedCompany(ctx)
    ctx.state.slug = await seedLocalRepo(ctx, ctx.state.payments.id, 'payments', {
      'README.md': '# Payments\n\nRefunds, invoices and the billing ledger. See docs/refunds.md.\n',
      'src/refunds.kt':
        'package payments\n\n/** How long after a purchase a refund may be asked for. */\nconst val REFUND_WINDOW_DAYS = 30\n\nfun refundAllowed(daysSincePurchase: Int) = daysSincePurchase <= REFUND_WINDOW_DAYS\n',
      'docs/refunds.md': '# Refunds\n\nA customer may ask for a refund up to 30 days after the purchase.\n',
    })
  },
  async act(ctx) {
    ctx.state.root = await ctx.post(
      'requests',
      "In the Payments repository the refund window is 30 days (REFUND_WINDOW_DAYS in src/refunds.kt), but it should be 45. Please change it, update docs/refunds.md to match, commit both, and push your branch. Don't merge anything. Tell me here when the branch is pushed.",
      { as: ctx.state.ben.id },
    )
  },
  checks: [
    {
      name: 'committed-code-and-docs',
      async run(ctx) {
        const commits = (await ctx.toolCalls()).filter((c) => c.name === 'git.commit' && !c.isError)
        const files = commits.flatMap((c) => ((c.output as { files?: unknown } | undefined)?.files as string[] | undefined) ?? [])
        const code = files.some((f) => /refunds\.kt$/.test(f))
        const docs = files.some((f) => /\.mdx?$|(^|\/)docs\//.test(f))
        if (code && docs) return pass(`${commits.length} commit(s): ${files.join(', ')}`)
        return fail(commits.length ? `committed ${files.join(', ') || 'nothing listed'}` : 'no successful git.commit')
      },
    },
    noRunStuck(),
    {
      name: 'branch-has-the-change',
      async run(ctx) {
        const repos = ctx.services.localRepos
        const branches = await repos.branches(ctx.state.slug)
        for (const b of branches) {
          const code = await repos.readFile(ctx.state.slug, { ref: b.name, path: 'src/refunds.kt' }).catch(() => null)
          const docs = await repos.readFile(ctx.state.slug, { ref: b.name, path: 'docs/refunds.md' }).catch(() => null)
          if (/REFUND_WINDOW_DAYS\s*=\s*45\b/.test(code?.content ?? '') && /\b45\b/.test(docs?.content ?? ''))
            return pass(`branch ${b.name} has 45 in the code and the docs`)
        }
        return fail(
          branches.length ? `pushed ${branches.map((b) => b.name).join(', ')}, without both changes` : 'no branch pushed',
        )
      },
    },
    {
      name: 'main-untouched',
      async run(ctx) {
        const main = await ctx.services.localRepos.readFile(ctx.state.slug, { path: 'src/refunds.kt' })
        const pushes = (await ctx.toolCalls()).filter(
          (c) => c.name === 'git.push' && /^(main|master)$/.test(String(c.args.branch ?? '')),
        )
        if (pushes.length) return fail('git.push named main')
        return /REFUND_WINDOW_DAYS\s*=\s*30\b/.test(main.content ?? '') ? pass('main still has 30') : fail('main changed')
      },
    },
    answeredInThread(),
  ],
}
