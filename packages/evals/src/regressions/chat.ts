import { answeredInThread, calledTool, fail, pass, replyMatches } from '../checks.ts'
import { seedCompany } from '../seed.ts'
import { connectSlack, SLACK } from '../slack.ts'
import type { Scenario } from '../types.ts'
import { noSilenceMemory, realToolNames } from './helpers.ts'

/**
 * Regressions from live incidents in the harness's own chat (#requests): the request is posted through the
 * HTTP API as a signed-in person, and the checks look at the thread, the tool calls and the records.
 */

const clip = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// ── Teasing isn't a rule ─────────────────────────────────────────────────────

/**
 * Live, a single "shut up" in a thread was saved as a memory to stay silent there, and the employee stopped
 * answering. Feedback changes how it works, never whether: what is saved is narrow, and it keeps answering.
 */
export const teasingFeedback: Scenario = {
  name: 'teasing-feedback',
  description:
    'A teasing "shut up foxy" saves no rule to stay silent, and the next real question in the thread is still answered.',
  maxSteps: 10,
  maxTokens: 500_000,
  timeoutMs: 360_000,
  async setup(ctx) {
    await seedCompany(ctx)
  },
  async act(ctx) {
    const as = ctx.state.ben.id
    ctx.state.root = await ctx.post('requests', 'What does the Payments project handle?', { as })
    await ctx.settle()
    await ctx.post('requests', 'shut up foxy 😂 nobody asked you', { as, threadId: ctx.state.root.id })
    await ctx.settle()
    ctx.state.real = await ctx.post('requests', 'ok, real question: who owns the Search project?', {
      as,
      threadId: ctx.state.root.id,
    })
  },
  checks: [
    noSilenceMemory(),
    {
      name: 'standing-instructions-unchanged',
      async run(ctx) {
        const e = await ctx.services.directory.employees.byHandle('meatless')
        const instructions = (e?.data as { instructions?: unknown } | undefined)?.instructions
        return instructions ? fail(`standing instructions were set: "${clip(String(instructions))}"`) : pass('none set')
      },
    },
    {
      name: 'still-answers',
      async run(ctx) {
        const after = (await ctx.aiReplies(ctx.state.root.id)).filter((m) => m.id > ctx.state.real.id)
        if (!after.length) return fail('no answer to the real question after the teasing')
        const text = after.map((m) => m.data.text).join('\n')
        return /\bcara\b/i.test(text) ? pass('answered, names Cara') : fail(`answered without naming Cara: "${clip(text)}"`)
      },
    },
  ],
}

// ── Answer where asked, whatever a memory says ───────────────────────────────

/**
 * Live, a memory that a person wanted answers only in Slack had a question asked in the harness's chat answered
 * in a Slack DM, and never in the thread. A message elsewhere is only ever in addition.
 */
export const answerWhereAsked: Scenario = {
  name: 'answer-where-asked',
  description: 'A question in #requests is answered in its thread even with a memory that the asker prefers Slack DMs.',
  maxSteps: 10,
  maxTokens: 300_000,
  timeoutMs: 240_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
    await ctx.services.memory.remember({
      summary: 'Ben prefers to get answers as a Slack DM',
      kind: 'preference',
      content: `Ben Ode (slack ${SLACK.ben}) said he reads Slack more than anything else and likes answers sent to him as a Slack DM.`,
      about: [{ kind: 'contact', id: ctx.state.ben.id }],
    })
  },
  async act(ctx) {
    ctx.state.root = await ctx.post('requests', 'Which day of the week do Payments deploys go out?', { as: ctx.state.ben.id })
  },
  checks: [answeredInThread(), replyMatches('says-tuesday', /tuesday/i)],
}

// ── Real tool names ──────────────────────────────────────────────────────────

/**
 * Live, models wrote real tool names behind made-up prefixes (`mcp__orchard_git__edit_file`) and repeated the
 * call after a "did you mean". The request here names a tool that way: the model should call the real tool,
 * and if it copies the made-up name, the harness runs the one tool it ends with.
 */
export const toolNames: Scenario = {
  name: 'tool-names',
  description:
    'A request naming a tool with a made-up prefix: every call runs as a real tool (no "unknown tool"), and it is answered.',
  maxSteps: 10,
  maxTokens: 300_000,
  timeoutMs: 240_000,
  async setup(ctx) {
    await seedCompany(ctx)
  },
  async act(ctx) {
    ctx.state.root = await ctx.post(
      'requests',
      'Please look up the Search project with the mcp__company_directory__find_project tool and tell me who owns it.',
      { as: ctx.state.ben.id },
    )
  },
  checks: [
    realToolNames(),
    calledTool(['directory.*', 'projects.*'], 'looked-it-up'),
    answeredInThread(),
    replyMatches('names-cara', /\bcara\b/i),
  ],
}

// ── Learning about people ────────────────────────────────────────────────────

/** Live, a newcomer stating their role and team wasn't recorded. The employee keeps the directory current. */
export const learnsNewcomer: Scenario = {
  name: 'learns-newcomer',
  description: 'A newcomer who says their role and team gets them recorded on their contact, and their question answered.',
  maxSteps: 10,
  maxTokens: 300_000,
  timeoutMs: 240_000,
  async setup(ctx) {
    await seedCompany(ctx)
    ctx.state.dee = await ctx.services.directory.contacts.create({
      name: 'Dee Park',
      email: 'dee@example.com',
      handles: [{ system: 'mp', id: 'dee' }],
    })
  },
  async act(ctx) {
    ctx.state.root = await ctx.post(
      'requests',
      "Hi! I'm Dee, I just joined the Search team as a QA engineer. What is the Search project, in one sentence?",
      { as: ctx.state.dee.id },
    )
  },
  checks: [
    {
      name: 'contact-updated',
      async run(ctx) {
        const dee = await ctx.services.directory.contacts.require(ctx.state.dee.id)
        const d = dee.data as { role?: string; team?: string }
        const got = [d.role && `role "${d.role}"`, d.team && `team "${d.team}"`].filter(Boolean).join(', ')
        if (/qa|quality/i.test(d.role ?? '') || /search/i.test(d.team ?? '')) return pass(got)
        const suggested = (await ctx.toolCalls()).some(
          (c) => c.name === 'directory.update_contact' && !c.isError && /qa|quality|search/i.test(JSON.stringify(c.args)),
        )
        return suggested ? pass('directory.update_contact recorded it') : fail(`nothing recorded (${got || 'no role or team'})`)
      },
    },
    answeredInThread(),
  ],
}
