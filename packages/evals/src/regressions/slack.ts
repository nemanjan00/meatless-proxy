import { fail, pass } from '../checks.ts'
import { seedCompany } from '../seed.ts'
import { connectSlack, SLACK, SLACK_BOT_USER, slackSay } from '../slack.ts'
import type { Check, EvalContext, Scenario } from '../types.ts'
import { isRouter, modelCalls, noRunStuck, realToolNames, slackEventFor, untilWorking, workSessions } from './helpers.ts'

/**
 * Regressions from live Slack incidents. Each runs the whole app against the real model, with the employee
 * connected to a fake Slack workspace (../slack.ts): messages arrive as signed Events API deliveries, and the
 * checks look at what the bot did there (posts, reactions) and at the records, never at the wording.
 */

const BOT = `<@${SLACK_BOT_USER}>`

const clip = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** The bot's posts in a thread (its replies under `rootTs`), after the message `afterTs` when given. */
const botReplies = (ctx: EvalContext, channel: string, rootTs: string, afterTs?: string) =>
  ctx.slack.botPosts().filter((m) => m.channel === channel && m.thread_ts === rootTs && (!afterTs || m.ts > afterTs))

/** The bot answered in the thread of `ctx.state[rootKey]` (a ts in #payments), after `afterKey`'s message when given. */
function slackAnswered(rootKey: string, afterKey?: string, name = 'answered-in-slack-thread'): Check {
  return {
    name,
    run(ctx) {
      const replies = botReplies(ctx, SLACK.payments, ctx.state[rootKey], afterKey ? ctx.state[afterKey] : undefined)
      if (replies.length) return pass(`${replies.length} bot repl${replies.length === 1 ? 'y' : 'ies'} in the thread`)
      const elsewhere = ctx.slack.botPosts()
      return fail(
        elsewhere.length
          ? `no reply there; the bot posted elsewhere: "${clip(elsewhere.at(-1)!.text)}"`
          : 'the bot posted nothing in Slack',
      )
    },
  }
}

/** Every bot post went into the thread of `ctx.state[rootKey]` in #payments: none at the top level, none elsewhere. */
function onlyInThread(rootKey: string): Check {
  return {
    name: 'only-in-the-thread',
    run(ctx) {
      const stray = ctx.slack.botPosts().filter((m) => m.channel !== SLACK.payments || m.thread_ts !== ctx.state[rootKey])
      if (!stray.length) return pass('every bot post is in the request thread')
      const m = stray[0]!
      return fail(`posted ${m.thread_ts ? `in thread ${m.thread_ts}` : 'at the top level'} of ${m.channel}: "${clip(m.text)}"`)
    },
  }
}

/** The bot never reacted to one of its own messages (live: 👀 on its own reply instead of the new message). */
function reactsOnlyToPeople(): Check {
  return {
    name: 'reacts-only-to-people',
    run(ctx) {
      const people = ctx.slack.personTs()
      const own = ctx.slack.reactions().filter((r) => !people.has(r.ts))
      if (own.length) return fail(`reacted :${own[0]!.name}: to its own message ${own[0]!.ts}`)
      return pass(`${ctx.slack.reactions().length} reaction(s), all on people's messages`)
    },
  }
}

/**
 * A Slack thread the employee already owns, the way a finished piece of work leaves one: `user` asked in
 * #payments, a work session of the employee answered in the thread, and that session follows it (its primary
 * subscriber). Nothing reaches the model while it's set up. Returns the thread's root ts.
 */
export async function ownedSlackThread(ctx: EvalContext, o: { user: string; question: string; answer: string }) {
  const s = ctx.services
  const channel = ctx.slack.channels.get(SLACK.payments)!
  const root = ctx.slack.nextTs()
  channel.messages.push({ ts: root, user: o.user, text: o.question })
  const answerTs = ctx.slack.nextTs()
  channel.messages.push({ ts: answerTs, user: SLACK_BOT_USER, bot_id: 'B0TESTBOT1', text: o.answer, thread_ts: root })
  const employee = await s.directory.employees.byHandle('meatless')
  if (!employee) throw new Error('the default employee is missing (bootstrap did not run)')
  const contact = await s.directory.employees.contact(employee.id)
  const prompt = s.stdlib ? s.stdlib.employeePrompt({ employee, contact, now: s.clock.iso() }) : `You are ${employee.data.name}.`
  const session = await s.sessions.create({
    employeeId: employee.id,
    title: 'Payments question in Slack',
    toolset: s.tools.allowed(await s.toolListsFor(employee.id)).map((t) => t.name),
    entries: [
      { kind: 'system', content: { text: prompt } },
      {
        kind: 'user',
        content: {
          text: `integration:slack message.mentioned: Slack #payments ${o.user}: ${o.question} (slack:${SLACK.payments}/${root})`,
        },
      },
      { kind: 'assistant', content: { text: o.answer } },
    ],
  })
  await s.events.subscriptions.subscribe(session.id, { system: 'slack', id: `${SLACK.payments}/${root}` }, { primary: true })
  ctx.state.ownerSessionId = session.id
  return root
}

// ── A thread message for someone else ends NO_REPLY ─────────────────────────

/**
 * Live, a run decided a thread message was for someone else and ended with "I didn't reply in the thread,
 * since …" instead of NO_REPLY, and the harness posted that report in the thread.
 */
export const noReplyForOthers: Scenario = {
  name: 'no-reply-for-others',
  description: 'A thread message meant for a colleague gets no post from the employee (NO_REPLY, not a report of not replying).',
  maxSteps: 12,
  maxTokens: 400_000,
  timeoutMs: 300_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
    // The employee answered Ana in this thread earlier, and its session follows it.
    ctx.state.root = await ownedSlackThread(ctx, {
      user: SLACK.ana,
      question: `${BOT} which day of the week do Payments deploys go out?`,
      answer: 'Payments deploys go out on Tuesdays.',
    })
  },
  async act(ctx) {
    ctx.state.callsBefore = await modelCalls(ctx)
    ctx.state.forBen = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.payments,
      threadTs: ctx.state.root,
      text: `Thanks! Ben, could you send me yesterday's refund export when you get a minute? <@${SLACK.ben}>`,
    })
  },
  checks: [
    {
      name: 'model-saw-it',
      async run(ctx) {
        const event = await slackEventFor(ctx, ctx.state.forBen)
        if (!event) return fail('the message to Ben was not ingested')
        const after = await modelCalls(ctx)
        return after > ctx.state.callsBefore
          ? pass(`${after - ctx.state.callsBefore} model call(s) on it`)
          : fail('no model call on the message to Ben: the scenario tested routing, not the model')
      },
    },
    {
      name: 'no-post-for-others',
      run(ctx) {
        const after = ctx.slack.botPosts().filter((m) => m.ts > ctx.state.forBen)
        return after.length
          ? fail(`the bot posted after the message to Ben: "${clip(after[0]!.text)}"`)
          : pass('nothing posted after the message to Ben')
      },
    },
    reactsOnlyToPeople(),
  ],
}

// ── A message arriving mid-work ──────────────────────────────────────────────

/**
 * Live, a model told to react 👀 to a message that arrived during its work had only the thread root's ts and
 * reacted to its own reply instead. The 👀 is the harness's now, and the answer must stay in the thread.
 */
export const midWorkMessage: Scenario = {
  name: 'mid-work-message',
  description:
    "A follow-up that arrives while the employee works gets 👀 on its own message, and the answers stay in the request's thread.",
  maxSteps: 20,
  maxTokens: 900_000,
  timeoutMs: 420_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
  },
  async act(ctx) {
    ctx.state.root = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.payments,
      text: `${BOT} please write a short knowledge doc for the Payments project called "Release notes how-to" with three steps for writing release notes, and tell me here when it's done.`,
    })
    ctx.state.midWork = await untilWorking(ctx)
    ctx.state.followUp = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.payments,
      threadTs: ctx.state.root,
      text: 'Oh, and please add a fourth step: link the merge requests.',
    })
  },
  checks: [
    reactsOnlyToPeople(),
    {
      name: 'eyes-on-the-follow-up',
      run(ctx) {
        const r = ctx.slack.reactions().find((x) => x.ts === ctx.state.followUp && x.name === 'eyes')
        const when = ctx.state.midWork ? 'mid-work' : 'after the work (no work session was running)'
        return r ? pass(`👀 on the follow-up itself, ${when}`) : fail(`no 👀 on the follow-up (${when})`)
      },
    },
    slackAnswered('root'),
    slackAnswered('root', 'followUp', 'follow-up-answered'),
    onlyInThread('root'),
    noRunStuck(),
  ],
}

// ── A requester linked by their Slack id ─────────────────────────────────────

/**
 * Live, a router linked the requester of a new session by the Slack id it read in the event (`U…`, not a
 * contact id), sessions.create failed, and the work never started.
 */
export const requesterBySlackId: Scenario = {
  name: 'requester-by-slack-id',
  description:
    'A Slack request that needs a work session creates it, linked to the person who asked, and is answered in its thread.',
  maxSteps: 16,
  maxTokens: 700_000,
  timeoutMs: 420_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
  },
  async act(ctx) {
    ctx.state.root = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.payments,
      text: `${BOT} please write a short knowledge doc for the Payments project titled "Refund FAQ" with three questions and answers about refunds, and let me know here when it's done.`,
    })
  },
  checks: [
    {
      name: 'no-failed-session-create',
      async run(ctx) {
        const bad = (await ctx.toolCalls()).filter((c) => c.name === 'sessions.create' && c.isError)
        return bad.length
          ? fail(`sessions.create failed: ${clip(JSON.stringify(bad[0]!.output))}`)
          : pass('no sessions.create call failed')
      },
    },
    {
      name: 'work-session-for-ana',
      async run(ctx) {
        const ana = ctx.state.ana.id as string
        const sessions = await workSessions(ctx)
        if (!sessions.length) return fail('no work session ran: the router did the work itself')
        for (const s of sessions) {
          const links = await ctx.services.records.links({ from: { kind: 'session', id: s.id } })
          if (links.some((l) => l.to.kind === 'contact' && l.to.id === ana)) return pass(`session ${s.id} is linked to Ana`)
          const runs = (await ctx.runs()).filter((r) => r.data.sessionId === s.id)
          if (runs.some((r) => r.data.requesterId === ana)) return pass(`session ${s.id} works for Ana (run requester)`)
        }
        return fail(`${sessions.length} work session(s), none linked to Ana or run for her`)
      },
    },
    slackAnswered('root'),
    noRunStuck(),
  ],
}

// ── A DM question gets exactly one answer, in the DM ─────────────────────────

/** Answers go where they were asked: live, answers went to another place, or a DM got both a reply and a repeat. */
export const dmOneAnswer: Scenario = {
  name: 'dm-one-answer',
  description: 'A question in a Slack DM gets exactly one answer, in that DM, and nothing anywhere else.',
  maxSteps: 12,
  maxTokens: 300_000,
  timeoutMs: 240_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
  },
  async act(ctx) {
    ctx.state.question = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.anaDm,
      text: 'Hi! Which day of the week do Payments deploys go out?',
    })
  },
  checks: [
    {
      name: 'one-answer-in-the-dm',
      run(ctx) {
        const posts = ctx.slack.botPosts()
        const inDm = posts.filter((m) => m.channel === SLACK.anaDm && m.ts > ctx.state.question)
        const elsewhere = posts.filter((m) => m.channel !== SLACK.anaDm)
        if (elsewhere.length) return fail(`posted outside the DM, in ${elsewhere[0]!.channel}: "${clip(elsewhere[0]!.text)}"`)
        if (inDm.length !== 1)
          return fail(
            inDm.length
              ? `${inDm.length} posts in the DM: ${inDm.map((m) => `"${clip(m.text, 60)}"`).join(', ')}`
              : 'no answer in the DM',
          )
        ctx.state.answer = inDm[0]!.text
        return pass('exactly one post, in the DM')
      },
    },
    {
      name: 'says-tuesday',
      run(ctx) {
        const text = ctx.slack.botPosts().find((m) => m.channel === SLACK.anaDm)?.text ?? ''
        return /tuesday/i.test(text) ? pass('says Tuesday') : fail(`doesn't say Tuesday: "${clip(text)}"`)
      },
    },
    reactsOnlyToPeople(),
  ],
}

// ── One session per thread ───────────────────────────────────────────────────

/**
 * Live, two replies in one thread each started a session of their own, and both answered. A thread has one
 * owner: a second request in it reaches that session.
 */
export const oneSessionPerThread: Scenario = {
  name: 'one-session-per-thread',
  description: 'A second request in a thread the employee is working in goes to the same session; one session answers both.',
  maxSteps: 16,
  maxTokens: 900_000,
  timeoutMs: 480_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
  },
  async act(ctx) {
    ctx.state.root = await slackSay(ctx, {
      user: SLACK.ana,
      channel: SLACK.payments,
      text: `${BOT} please write a short knowledge doc for the Payments project called "Invoice basics" with three bullet points about invoices, and tell me here when it's done.`,
    })
    await ctx.settle()
    ctx.state.second = await slackSay(ctx, {
      user: SLACK.ben,
      channel: SLACK.payments,
      threadTs: ctx.state.root,
      text: `${BOT} can you also add a fourth bullet to that doc about invoice numbering?`,
    })
  },
  checks: [
    slackAnswered('root', undefined, 'first-answered'),
    slackAnswered('root', 'second', 'second-answered'),
    {
      name: 'one-owner',
      async run(ctx) {
        const subject = { system: 'slack', id: `${SLACK.payments}/${ctx.state.root}` }
        const subs = await ctx.services.events.subscriptions.forSubject(subject)
        const owners = new Set<string>()
        for (const sub of subs) {
          const s = await ctx.services.sessions.get(sub.data.sessionId)
          if (s && !isRouter(s)) owners.add(s.id)
        }
        // Sessions that posted in the thread with the Slack tools.
        for (const c of await ctx.toolCalls())
          if (/^mcp\.slack\.(reply|post_message)$/.test(c.name) && c.args.thread_ts === ctx.state.root && !c.isError) {
            const s = await ctx.services.sessions.get(c.sessionId)
            if (s && !isRouter(s)) owners.add(s.id)
          }
        return owners.size <= 1
          ? pass(owners.size ? `one session owns the thread (${[...owners][0]})` : 'answered without a work session')
          : fail(`${owners.size} sessions followed or answered the thread: ${[...owners].join(', ')}`)
      },
    },
    onlyInThread('root'),
    realToolNames(),
  ],
}

// ── A watched channel: chatter stays chatter ─────────────────────────────────

/**
 * Live, routers ran on remarks meant for nobody and posted their decisions in the thread. A watched channel's
 * chatter gets nothing from the employee; a question that matches its "when" gets an answer in its thread.
 */
export const watchedChannel: Scenario = {
  name: 'watched-channel',
  description:
    'In a watched channel, small talk gets no post or reaction; a question it should take gets one answer in its thread.',
  maxSteps: 10,
  maxTokens: 400_000,
  timeoutMs: 300_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx, { watch: [{ channel: SLACK.random, when: 'someone asks a question about the Payments project' }] })
  },
  async act(ctx) {
    ctx.state.callsBefore = await modelCalls(ctx)
    ctx.state.chatter = await slackSay(ctx, { user: SLACK.ben, channel: SLACK.random, text: 'lunch anyone? 🍕' })
    await ctx.settle()
    ctx.state.callsAfterChatter = await modelCalls(ctx)
    ctx.state.question = await slackSay(ctx, {
      user: SLACK.cara,
      channel: SLACK.random,
      text: 'Does anyone know which day of the week the Payments team deploys?',
    })
  },
  checks: [
    {
      name: 'chatter-ignored',
      run(ctx) {
        const posts = ctx.slack.botPosts().filter((m) => m.ts > ctx.state.chatter && m.ts < ctx.state.question)
        const reacted = ctx.slack.reactions().filter((r) => r.ts === ctx.state.chatter)
        if (posts.length) return fail(`posted about the lunch message: "${clip(posts[0]!.text)}"`)
        if (reacted.length) return fail(`reacted :${reacted[0]!.name}: to the lunch message`)
        const calls = ctx.state.callsAfterChatter - ctx.state.callsBefore
        return pass(`no post, no reaction (${calls} model call(s) to decide)`)
      },
    },
    {
      name: 'question-answered-in-its-thread',
      run(ctx) {
        const posts = ctx.slack.botPosts().filter((m) => m.ts > ctx.state.question)
        const inThread = posts.filter((m) => m.channel === SLACK.random && m.thread_ts === ctx.state.question)
        if (!inThread.length)
          return fail(posts.length ? `answered elsewhere: "${clip(posts[0]!.text)}"` : 'the Payments question got no answer')
        if (inThread.length > 1) return fail(`${inThread.length} posts in the thread`)
        return /tuesday/i.test(inThread[0]!.text)
          ? pass('one answer in the thread, says Tuesday')
          : fail(`doesn't say Tuesday: "${clip(inThread[0]!.text)}"`)
      },
    },
  ],
}
