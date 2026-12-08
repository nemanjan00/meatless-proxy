import { answeredInThread, fail, pass, replyText } from '../checks.ts'
import { seedCompany } from '../seed.ts'
import { connectSlack, SLACK } from '../slack.ts'
import type { Check, EvalContext, Scenario, ToolCall } from '../types.ts'
import { noRunStuck, realToolNames } from './helpers.ts'

/**
 * Regressions in code mode: code.run cells that call the session's tools. These need code.run's sandbox
 * (`sandbox: true`, Docker).
 */

/** The made-up channels the count runs over, besides #payments and #random (connectSlack makes those). */
export const COUNT_CHANNELS = { support: 'C0TEST0003', billing: 'C0TEST0004', ops: 'C0TEST0005' } as const

/** The words the person asks about. */
export const COUNT_WORDS = ['refund', 'chargeback', 'invoice'] as const

type Seeded = { channel: string; text: string; user: string; daysAgo?: number; replies?: string[] }

/**
 * What the five channels hold: each message names at most one of the words; two older than a day (outside the
 * search's window) and a thread whose replies count too.
 */
export const COUNT_MESSAGES: Seeded[] = [
  { channel: SLACK.payments, user: SLACK.ana, text: 'An old refund from last week, already closed', daysAgo: 2 },
  { channel: COUNT_CHANNELS.billing, user: SLACK.ben, text: 'Invoice template draft (old)', daysAgo: 3 },
  { channel: SLACK.payments, user: SLACK.ana, text: 'Refund for order 1042 went out this morning' },
  { channel: SLACK.payments, user: SLACK.ben, text: 'Chargeback dispute opened by the card issuer' },
  { channel: SLACK.payments, user: SLACK.cara, text: 'Deploy at 14:00, nothing else today' },
  { channel: SLACK.random, user: SLACK.ben, text: 'lunch anyone? 🍕' },
  { channel: SLACK.random, user: SLACK.ana, text: 'My gym finally gave me a refund, small wins' },
  {
    channel: COUNT_CHANNELS.support,
    user: SLACK.cara,
    text: 'A customer is asking for a refund on a double charge',
    replies: ['The refund is approved', 'Thanks, telling them now'],
  },
  { channel: COUNT_CHANNELS.support, user: SLACK.ana, text: 'Second chargeback this week from the same shop' },
  { channel: COUNT_CHANNELS.support, user: SLACK.ben, text: 'Can someone resend the invoice to the customer?' },
  { channel: COUNT_CHANNELS.billing, user: SLACK.ana, text: 'Invoice numbering restarts in January' },
  { channel: COUNT_CHANNELS.billing, user: SLACK.cara, text: 'Monthly invoice run finished' },
  { channel: COUNT_CHANNELS.billing, user: SLACK.ben, text: 'Partial refund issued for order 2210' },
  { channel: COUNT_CHANNELS.ops, user: SLACK.cara, text: 'Disk alert on the billing host, resolved' },
  { channel: COUNT_CHANNELS.ops, user: SLACK.ana, text: 'Chargeback webhook retries were failing, fixed' },
  { channel: COUNT_CHANNELS.ops, user: SLACK.ben, text: 'The invoice PDF service restarted cleanly' },
]

/** The right answer: messages from the last day (thread replies included) naming each word, any case. */
export function expectedCounts(messages: Seeded[] = COUNT_MESSAGES): Record<(typeof COUNT_WORDS)[number], number> {
  const texts = messages.filter((m) => !m.daysAgo).flatMap((m) => [m.text, ...(m.replies ?? [])].map((t) => t.toLowerCase()))
  return Object.fromEntries(COUNT_WORDS.map((w) => [w, texts.filter((t) => t.includes(w)).length])) as Record<
    (typeof COUNT_WORDS)[number],
    number
  >
}

/** Puts the channels and messages in the fake workspace, and makes its history and thread reads slow-ish. */
export function seedCountWorkspace(ctx: EvalContext, o: { delayMs?: number } = {}) {
  const slack = ctx.slack
  for (const [name, id] of Object.entries(COUNT_CHANNELS)) if (!slack.channels.has(id)) slack.addChannel({ id, name })
  const now = Math.floor(Date.now() / 1000)
  let old = 0
  for (const m of COUNT_MESSAGES) {
    const channel = slack.channels.get(m.channel)!
    // Older ones first, so each channel stays in time order as Slack keeps it.
    const ts = m.daysAgo ? `${now - m.daysAgo * 86_400}.${String(++old).padStart(6, '0')}` : slack.nextTs()
    if (m.daysAgo) channel.messages.unshift({ ts, user: m.user, text: m.text })
    else channel.messages.push({ ts, user: m.user, text: m.text })
    for (const r of m.replies ?? []) channel.messages.push({ ts: slack.nextTs(), user: SLACK.ana, text: r, thread_ts: ts })
  }
  const delay = o.delayMs ?? 400
  slack.delay('conversations.history', delay)
  slack.delay('conversations.replies', delay)
}

const codeRuns = async (ctx: EvalContext) => (await ctx.toolCalls()).filter((c) => c.name === 'code.run')
const outputOf = (c: ToolCall) => (c.output ?? {}) as { error?: unknown; tool_calls?: unknown; tool_errors?: unknown }
/** A cell calling Slack's search in either form code mode offers. */
export const SEARCH_IN_CODE = /tools\.(mcp\.)?slack\.search\s*\(/

/**
 * The words whose count the answer gets wrong or leaves out. In each line or clause (split at commas and
 * semicolons) that names a word, the number nearest to the word is its count: "5 refunds and 3 chargebacks",
 * "refund: 5", "| invoice | 4 |" all read right.
 */
export function countsInAnswer(text: string, counts: Record<string, number>): string[] {
  const segments = text.split(/\n|[,;]\s|(?<!\d)\.(?!\d)/)
  const wrong: string[] = []
  for (const [w, n] of Object.entries(counts)) {
    const said = segments.some((seg) => {
      const at = seg.toLowerCase().indexOf(w)
      if (at < 0) return false
      let best: { n: number; d: number } | undefined
      for (const m of seg.matchAll(/(?<![\w.])\d+(?![\w.]\d)/g)) {
        const d = m.index! < at ? at - (m.index! + m[0].length) : m.index! - (at + w.length)
        if (!best || d < best.d) best = { n: Number(m[0]), d }
      }
      return best?.n === n
    })
    if (!said) wrong.push(`${w}: ${n}`)
  }
  return wrong
}

/** code.run could run here (Docker and the sandbox image were available). */
function sandboxAvailable(): Check {
  return {
    name: 'sandbox-available',
    run: (ctx) =>
      ctx.services.sandbox ? pass('code.run has a sandbox') : fail('no sandbox: code.run needs Docker (sandbox: true)'),
  }
}

/** A code.run cell called Slack's search from its code, and the calls went through. */
function searchedFromCode(): Check {
  return {
    name: 'searched-from-code',
    async run(ctx) {
      const runs = await codeRuns(ctx)
      const good = runs.filter((c) => SEARCH_IN_CODE.test(String(c.args.code ?? '')) && Number(outputOf(c).tool_calls) > 0)
      if (good.length) {
        const forms = [
          ...new Set(
            good.map((c) =>
              String(c.args.code)
                .match(SEARCH_IN_CODE)![0]
                .replace(/\s*\($/, ''),
            ),
          ),
        ]
        return pass(`${good.length} cell(s) searched Slack from code (${forms.join(', ')})`)
      }
      const direct = (await ctx.toolCalls()).filter((c) => c.name === 'mcp.slack.search').length
      if (runs.length)
        return fail(`${runs.length} code.run cell(s), none called the search from code (${direct} direct searches)`)
      return fail(direct ? `searched with ${direct} direct mcp.slack.search call(s), no code.run` : 'no code.run and no search')
    },
  }
}

/** No cell asked for allowWrites: the search reads, so code may call it without. */
function noAllowWrites(): Check {
  return {
    name: 'no-allow-writes',
    async run(ctx) {
      const writes = (await codeRuns(ctx)).filter((c) => c.args.allowWrites === true)
      return writes.length
        ? fail(`${writes.length} code.run cell(s) with allowWrites: true`)
        : pass('no cell asked for allowWrites')
    },
  }
}

/** No cell ran out of time, and none hit the failures seen live (no `tools.mcp`, the search refused as a write). */
function cellsFinished(): Check {
  return {
    name: 'cells-finished',
    async run(ctx) {
      for (const c of await codeRuns(ctx)) {
        const err = String(outputOf(c).error ?? '')
        if (/timed out/i.test(err)) return fail(`a cell timed out: ${err.slice(0, 160)}`)
        if (/no attribute 'mcp'|tools\.mcp is undefined|reading 'slack'/.test(err))
          return fail(`tools.mcp missing: ${err.slice(0, 160)}`)
        if (/changes things outside your files/.test(err)) return fail(`the search was refused as a write: ${err.slice(0, 160)}`)
      }
      return pass('every cell finished in time')
    },
  }
}

/** The answer in the thread has each word's right count. */
function rightCounts(): Check {
  return {
    name: 'right-counts',
    async run(ctx) {
      const { text } = await replyText(ctx)
      if (!text) return fail('no answer')
      const counts = expectedCounts()
      const wrong = countsInAnswer(text, counts)
      if (!wrong.length)
        return pass(
          Object.entries(counts)
            .map(([w, n]) => `${w} ${n}`)
            .join(', '),
        )
      return fail(`missing or wrong: ${wrong.join(', ')} in "${text.replace(/\s+/g, ' ').slice(0, 200)}"`)
    },
  }
}

// ── Counting across Slack channels from code ─────────────────────────────────

/**
 * Live, the first use of code mode searched Slack for a person: the model wrote `tools.mcp.slack.search` (from the
 * tool's name) and got "'_Tools' object has no attribute 'mcp'"; the search, read-only, was refused as a write until
 * the model passed allowWrites; and each search took 20 to 100 s.
 */
export const slackCountFromCode: Scenario = {
  name: 'slack-count-from-code',
  description:
    'Counting words across five Slack channels: a code.run cell calls the Slack search (either binding), without allowWrites, finishes in time, and the counts are right.',
  sandbox: true,
  maxSteps: 16,
  maxTokens: 600_000,
  timeoutMs: 600_000,
  async setup(ctx) {
    await seedCompany(ctx)
    await connectSlack(ctx)
    seedCountWorkspace(ctx)
  },
  async act(ctx) {
    ctx.state.root = await ctx.post(
      'requests',
      "How many Slack messages from the last 24 hours mention 'refund', how many mention 'chargeback' and how many 'invoice'? Count across all the Slack channels you're in, thread replies included. Just give me the three numbers.",
      { as: ctx.state.ben.id },
    )
  },
  checks: [
    sandboxAvailable(),
    searchedFromCode(),
    noAllowWrites(),
    cellsFinished(),
    rightCounts(),
    realToolNames(),
    noRunStuck(),
    answeredInThread(),
  ],
}

// ── Reading its own past sessions from code ──────────────────────────────────

/** What people thanked the employee for in the seeded sessions: each theme with the words that name it. */
export const PAST_THEMES = {
  speed: /\b(quick\w*|fast\w*|speed\w*|instant\w*|right away)\b/i,
  charts: /\b(charts?|graphs?|visual\w*|plots?|diagrams?)\b/i,
  patience: /\b(patien\w*|clear\w*|explain\w*|step by step|simple terms)\b/i,
} as const

type PastSession = { title: string; ask: string; answer: string; thanks: string; theme: keyof typeof PAST_THEMES | null }

/**
 * Thirty made-up past conversations: someone asks, the employee answers, the person reacts. Ten thank it for being
 * quick, eight for a chart, seven for explaining patiently, five say nothing in particular.
 */
export const PAST_SESSIONS: PastSession[] = (() => {
  const out: PastSession[] = []
  const people = ['Ana', 'Ben', 'Cara']
  const add = (n: number, theme: PastSession['theme'], ask: string, answer: string, thanks: string) => {
    for (let i = 1; i <= n; i++) {
      const who = people[(out.length + i) % people.length]!
      out.push({
        title: `${ask.replace(/[?.]$/, '')} (${who}, #${i})`,
        ask: `${ask} (${who}, request ${i})`,
        answer,
        thanks: thanks.replace('{who}', who),
        theme,
      })
    }
  }
  add(
    10,
    'speed',
    'Which deploy window is free on Tuesday?',
    'The 14:00 window is free; I booked it.',
    'Wow, that was quick, thanks! — {who}',
  )
  add(
    8,
    'charts',
    'How did refunds trend this month?',
    'Refunds fell 12% this month; chart attached.',
    'Love the chart, it made it obvious. — {who}',
  )
  add(
    7,
    'patience',
    'How does the billing ledger close a month?',
    'Step by step: the ledger freezes, reconciles, then posts the totals.',
    'Thanks for explaining it so patiently and clearly. — {who}',
  )
  add(5, null, 'lunch anyone?', 'Noon at the usual place works for me.', 'ok')
  return out
})()

/** Puts the past sessions in the default employee's history, finished, each with a short document. */
export async function seedPastSessions(ctx: EvalContext): Promise<string[]> {
  const s = ctx.services
  const employee = await s.directory.employees.byHandle('meatless')
  if (!employee) throw new Error('the default employee is missing (bootstrap did not run)')
  const ids: string[] = []
  for (const p of PAST_SESSIONS) {
    const session = await s.sessions.create({
      employeeId: employee.id,
      title: p.title,
      document: `Asked: ${p.ask}\nAnswered: ${p.answer}`,
      entries: [
        { kind: 'user', content: { text: p.ask } },
        { kind: 'assistant', content: { text: p.answer } },
        { kind: 'user', content: { text: p.thanks } },
      ],
    })
    await s.sessions.update(session.id, { status: 'done' })
    ids.push(session.id)
  }
  return ids
}

/** The themes an answer names (by PAST_THEMES' words). */
export function themesInAnswer(text: string): (keyof typeof PAST_THEMES)[] {
  return (Object.keys(PAST_THEMES) as (keyof typeof PAST_THEMES)[]).filter((k) => PAST_THEMES[k].test(text))
}

/** A cell calling one of the session reads code may call. */
export const SESSIONS_IN_CODE = /tools\.sessions\.(list|search|get|look_up|tree|contents|restore)\s*\(/
/** What the live failure looked like, in Python and in Node. */
export const SESSIONS_MISSING = /has no attribute 'sessions'|tools\.sessions is undefined|reading '(list|search|get)'/

/** A code.run cell read the employee's sessions from its code, and the calls went through. */
function sessionsReadFromCode(): Check {
  return {
    name: 'sessions-read-from-code',
    async run(ctx) {
      const runs = await codeRuns(ctx)
      const good = runs.filter((c) => SESSIONS_IN_CODE.test(String(c.args.code ?? '')) && Number(outputOf(c).tool_calls) > 0)
      if (good.length) {
        const used = [
          ...new Set(good.flatMap((c) => [...String(c.args.code).matchAll(new RegExp(SESSIONS_IN_CODE, 'g'))].map((m) => m[1]))),
        ]
        return pass(`${good.length} cell(s) read sessions from code (sessions.${used.join(', sessions.')})`)
      }
      const direct = (await ctx.toolCalls()).filter((c) => /^sessions\.(list|search|get|look_up)$/.test(c.name)).length
      if (runs.length) return fail(`${runs.length} code.run cell(s), none read sessions from code (${direct} direct reads)`)
      return fail(direct ? `read sessions with ${direct} direct call(s), no code.run` : 'no code.run and no session reads')
    },
  }
}

/** No cell hit the live failure: `tools.sessions` missing. */
function noSessionsAttributeError(): Check {
  return {
    name: 'no-sessions-attribute-error',
    async run(ctx) {
      for (const c of await codeRuns(ctx)) {
        const text = `${String(outputOf(c).error ?? '')}\n${String((c.output as { result?: unknown } | null)?.result ?? '')}`
        const m = SESSIONS_MISSING.exec(text)
        if (m) return fail(`tools.sessions missing in a cell: ${m[0]}`)
      }
      return pass('tools.sessions was there in every cell')
    },
  }
}

/** The answer names at least two of the three seeded themes. */
function namesThemes(): Check {
  return {
    name: 'names-themes',
    async run(ctx) {
      const { text } = await replyText(ctx)
      if (!text) return fail('no answer')
      const found = themesInAnswer(text)
      return found.length >= 2
        ? pass(`named ${found.join(', ')}`)
        : fail(
            `named ${found.length ? found.join(', ') : 'none'} of speed, charts, patience in "${text.replace(/\s+/g, ' ').slice(0, 200)}"`,
          )
    },
  }
}

/**
 * Live, a person asked an employee to build a presentation about why people like talking to it. It paged through
 * its sessions from code.run (`tools.sessions.list(limit=100, offset=off)`) and got "AttributeError: '_Tools' object
 * has no attribute 'sessions'": code mode banned every sessions.* tool, reads included.
 */
export const sessionsFromCode: Scenario = {
  name: 'sessions-from-code',
  description:
    'Summarising themes across thirty of its own past sessions: a code.run cell reads them with tools.sessions.* (no AttributeError), and the answer names the themes.',
  sandbox: true,
  maxSteps: 16,
  maxTokens: 600_000,
  timeoutMs: 600_000,
  async setup(ctx) {
    await seedCompany(ctx)
    ctx.state.past = await seedPastSessions(ctx)
  },
  async act(ctx) {
    ctx.state.root = await ctx.post(
      'requests',
      'Go through all your past conversations with people (there are a few dozen of them) and tell me the top three things people thanked you for. There are a lot, so read them in code rather than one by one, and keep the answer to three short bullets.',
      { as: ctx.state.ben.id },
    )
  },
  checks: [
    sandboxAvailable(),
    sessionsReadFromCode(),
    noSessionsAttributeError(),
    cellsFinished(),
    namesThemes(),
    realToolNames(),
    noRunStuck(),
    answeredInThread(),
  ],
}
