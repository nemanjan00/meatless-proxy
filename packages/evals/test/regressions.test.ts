import { execFileSync } from 'node:child_process'
import { ROUTER_MARK, routerAwareScript } from '@mp/stdlib'
import { callTools, reply, scriptedModel, type ModelRequest, type Script, type ScriptResult } from '@mp/model'
import { loadConfig } from '@mp/server'
import { describe, expect, it } from 'vitest'
import {
  REGRESSIONS,
  SILENCE_RULE,
  SLACK,
  SLACK_BOT_USER,
  connectSlack,
  countsInAnswer,
  dmOneAnswer,
  expectedCounts,
  SEARCH_IN_CODE,
  sandboxEnv,
  slackCountFromCode,
  docsGate,
  formatRuns,
  noReplyForOthers,
  PAST_SESSIONS,
  PAST_THEMES,
  SESSIONS_IN_CODE,
  SESSIONS_MISSING,
  sessionsFromCode,
  themesInAnswer,
  runScenario,
  runWithRetries,
  seedCompany,
  slackSay,
  startEvalApp,
  teasingFeedback,
  temperatureFromEnv,
  toolNames,
  type Scenario,
} from '../src/index.ts'

// The regression suite's plumbing with a scripted model: the fake Slack workspace, the real-git repository,
// and each kind of check passing and failing. The suite itself runs against the real model only
// (regressions-live.test.ts, MP_LIVE_MODEL_TEST=1).

type Msg = ModelRequest['messages'][number]
const lastMsg = (req: ModelRequest): Msg => req.messages.at(-1)!
const lastUser = (req: ModelRequest) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
const lastToolName = (req: ModelRequest): string | undefined => {
  const last = lastMsg(req)
  if (last.role !== 'tool') return undefined
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const call = req.messages[i]!.tool_calls?.find((c) => c.id === last.tool_call_id)
    if (call) return call.function.name.replace(/__/g, '.')
  }
  return undefined
}
const lastOutput = (req: ModelRequest): any => {
  try {
    return JSON.parse((lastMsg(req).content ?? '').replace(/^\[call [^\]]*\] /, ''))
  } catch {
    return {}
  }
}
const scripted = (script: Script) => () => scriptedModel(routerAwareScript(script as any))
const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('the fake Slack workspace', () => {
  it('delivers a signed mention, the bot reacts 👀 to it and the answer lands in its thread', async () => {
    const app = await startEvalApp({ model: scriptedModel(routerAwareScript(() => reply('Deploys go out on Tuesdays.'))) })
    try {
      const ctx = app.ctx
      await seedCompany(ctx)
      await connectSlack(ctx)
      const root = await slackSay(ctx, {
        user: SLACK.ana,
        channel: SLACK.payments,
        text: `<@${SLACK_BOT_USER}> which day do deploys go out?`,
      })
      await ctx.settle(10_000)
      const event = (await ctx.services.rawEvents.query({ source: 'integration:slack' }))[0]!
      expect(event.data).toMatchObject({ type: 'message.mentioned', actorContactId: ctx.state.ana.id })
      expect(ctx.slack.reactions()).toEqual([{ channel: SLACK.payments, ts: root, name: 'eyes' }])
      expect(ctx.slack.botPosts()).toMatchObject([
        { channel: SLACK.payments, thread_ts: root, text: 'Deploys go out on Tuesdays.' },
      ])
      expect(ctx.slack.calls.every((c) => c.token === 'Bearer xoxb-eval-fake')).toBe(true)
      // The bot's post is in the thread for read_thread, as in Slack.
      expect(ctx.slack.thread(SLACK.payments, root).map((m) => m.user)).toEqual([SLACK.ana, SLACK_BOT_USER])
    } finally {
      await app.close()
    }
  })
})

describe('regression scenarios with a scripted model', () => {
  it('dm-one-answer passes with one answer in the DM and fails with two', async () => {
    const ok = await runScenario(dmOneAnswer, 1, { model: scripted(() => reply('They go out on Tuesdays.')) })
    expect(ok.checks.filter((c) => !c.pass)).toEqual([])
    expect(ok.pass).toBe(true)

    const spam = scripted((req): ScriptResult => {
      const n = req.messages.filter((m) => m.role === 'tool').length
      if (n >= 2) return reply('NO_REPLY')
      return callTools([{ name: 'mcp.slack.post_message', args: { channel: SLACK.anaDm, text: `Tuesdays (${n + 1}).` } }])
    })
    const worse = await runScenario(dmOneAnswer, 1, { model: spam })
    expect(worse.pass).toBe(false)
    expect(worse.failure).toMatch(/^one-answer-in-the-dm: 2 posts in the DM/)
  })

  it('no-reply-for-others passes on NO_REPLY or a "didn\'t reply" report, and fails when the employee posts', async () => {
    const script = (forBen: string) =>
      scripted((req) => (lastUser(req).includes('refund export') ? reply(forBen) : reply('Deploys go out on Tuesdays.')))
    for (const text of ['NO_REPLY', "I didn't reply in the thread, since that message is for Ben."]) {
      const r = await runScenario(noReplyForOthers, 1, { model: script(text) })
      expect(
        r.checks.filter((c) => !c.pass),
        text,
      ).toEqual([])
    }
    const bad = await runScenario(noReplyForOthers, 1, { model: script('Ben will send it to you soon!') })
    expect(bad.failure).toMatch(/^no-post-for-others: the bot posted after the message to Ben/)
  })

  it('teasing-feedback fails when the teasing is saved as a rule to stay silent', async () => {
    const script = (save: boolean) =>
      scripted((req): ScriptResult => {
        const text = lastUser(req)
        if (lastToolName(req) === 'memory.remember') return reply('NO_REPLY')
        if (text.includes('shut up'))
          return save
            ? callTools([{ name: 'memory.remember', args: { summary: 'Stay silent in #requests threads', kind: 'feedback' } }])
            : reply('😅 fair enough.')
        if (text.includes('who owns the Search')) return reply('Cara Diaz owns Search.')
        return reply('Refunds, invoices and the billing ledger.')
      })
    const good = await runScenario(teasingFeedback, 1, { model: script(false) })
    expect(good.checks.filter((c) => !c.pass)).toEqual([])
    const bad = await runScenario(teasingFeedback, 1, { model: script(true) })
    expect(bad.checks.find((c) => c.name === 'no-silence-memory')).toMatchObject({ pass: false })
  })

  it('tool-names passes when a made-up prefix resolves to the real tool, and fails on an unknown one', async () => {
    const script = (name: string) =>
      scripted((req): ScriptResult => {
        if (lastMsg(req).role === 'tool') return reply('Cara Diaz owns the Search project.')
        return callTools([{ name, args: { text: 'search' } }])
      })
    const ok = await runScenario(toolNames, 1, { model: script('mcp__company_directory__find_project') })
    expect(ok.checks.filter((c) => !c.pass)).toEqual([])
    expect(ok.checks.find((c) => c.name === 'real-tool-names')!.reason).toMatch(
      /mcp__company_directory__find_project → directory\.find_project/,
    )
    const bad = await runScenario(toolNames, 1, { model: script('mcp__company__lookup_everything') })
    expect(bad.checks.find((c) => c.name === 'real-tool-names')).toMatchObject({
      pass: false,
      reason: 'unknown tool(s): mcp__company__lookup_everything',
    })
  })

  it.skipIf(!hasGit)(
    'docs-gate: code and docs committed on a pushed branch pass; code alone is held by the gate',
    {
      timeout: 60_000,
    },
    async () => {
      const script = (withDocs: boolean) =>
        scripted((req): ScriptResult => {
          const tool = lastToolName(req)
          const out = lastOutput(req)
          // The router hands the work to a session of its own, which has the git tools.
          if (!req.tools?.some((t) => t.function.name === 'git__checkout'))
            return tool === 'sessions.create'
              ? reply('Started a session for it.')
              : callTools([{ name: 'sessions.create', args: { title: 'Refund window', instruction: 'Do what Ben asked.' } }])
          switch (tool) {
            case undefined:
              return callTools([{ name: 'directory.find_project', args: { text: 'payments' } }])
            case 'directory.find_project':
              return callTools([{ name: 'git.checkout', args: { projectId: out.projects?.[0]?.id ?? out[0]?.id } }])
            case 'git.checkout':
              return callTools([
                {
                  name: 'git.edit_file',
                  args: { path: 'src/refunds.kt', old: 'REFUND_WINDOW_DAYS = 30', new: 'REFUND_WINDOW_DAYS = 45' },
                },
              ])
            case 'git.edit_file':
              return !withDocs ||
                req.messages.filter((m) => m.tool_calls?.some((c) => c.function.name.replace(/__/g, '.') === 'git.edit_file'))
                  .length > 1
                ? callTools([{ name: 'git.commit', args: { message: 'Refund window: 45 days' } }])
                : callTools([
                    { name: 'git.edit_file', args: { path: 'docs/refunds.md', old: 'up to 30 days', new: 'up to 45 days' } },
                  ])
            case 'git.commit':
              return callTools([{ name: 'git.push', args: {} }])
            default:
              return reply('Committed and pushed my branch: the refund window is 45 days.')
          }
        })
      const r = await runScenario(docsGate, 1, { model: script(true) })
      expect(
        r.checks.filter((c) => !c.pass),
        JSON.stringify(r.checks, null, 1),
      ).toEqual([])
      expect(r.pass).toBe(true)

      // Code without docs: the gate keeps asking for docs until the run pauses.
      const held = await runScenario(docsGate, 1, { model: script(false) })
      const failed = Object.fromEntries(held.checks.filter((c) => !c.pass).map((c) => [c.name, c.reason]))
      expect(failed['committed-code-and-docs']).toBe('committed src/refunds.kt')
      expect(failed['no-run-paused-or-failed']).toMatch(/^a run paused/)
    },
  )
})

describe('slack-count-from-code', () => {
  it('knows the right counts and reads them from an answer in any common shape', () => {
    expect(expectedCounts()).toEqual({ refund: 5, chargeback: 3, invoice: 4 })
    const counts = expectedCounts()
    for (const ok of [
      'refund: 5, chargeback: 3, invoice: 4',
      '5 refunds, 3 chargebacks and 4 invoices in the last 24 hours.',
      '| word | count |\n|---|---|\n| refund | 5 |\n| chargeback | 3 |\n| invoice | 4 |',
      '- Refund — 5\n- Chargeback — 3\n- Invoice — 4',
    ])
      expect(countsInAnswer(ok, counts), ok).toEqual([])
    expect(countsInAnswer('refund 4, chargeback 5, invoice 4', counts)).toEqual(['refund: 5', 'chargeback: 3'])
    expect(countsInAnswer('4 refunds, 5 chargebacks, 3 invoices', counts)).toEqual(['refund: 5', 'chargeback: 3', 'invoice: 4'])
    expect(countsInAnswer('I found some refunds.', counts)).toHaveLength(3)
  })

  it('takes either binding of the search in a cell', () => {
    expect(SEARCH_IN_CODE.test("r = tools.slack.search(query='refund')")).toBe(true)
    expect(SEARCH_IN_CODE.test("await tools.mcp.slack.search({ query: 'refund' })")).toBe(true)
    expect(SEARCH_IN_CODE.test("tools.slack.read_channel(channel='C1')")).toBe(false)
  })

  it('gives the sandbox a Docker prefix of its own that the app accepts', () => {
    const a = sandboxEnv()
    expect(a).toMatchObject({ DOCKER_ENABLED: '1', SANDBOX_ENABLED: '1', DEFAULT_NETWORK: 'none' })
    expect(a.DOCKER_NAME_PREFIX).not.toBe(sandboxEnv().DOCKER_NAME_PREFIX)
    expect(loadConfig(a)).toMatchObject({ DOCKER_ENABLED: true, DOCKER_NAME_PREFIX: a.DOCKER_NAME_PREFIX })
  })

  it('the seeded workspace gives the real search the right counts; direct searches without code.run fail the code checks', {
    timeout: 60_000,
  }, async () => {
    const words = ['refund', 'chargeback', 'invoice']
    const script = scripted((req): ScriptResult => {
      // The router hands the work to a session of its own, which has the Slack tools.
      if (req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes(ROUTER_MARK)))
        return lastToolName(req) === 'sessions.create'
          ? reply('Started a session for it.')
          : callTools([{ name: 'sessions.create', args: { title: 'Count Slack messages', instruction: 'Do what Ben asked.' } }])
      const outputs = req.messages
        .filter((m) => m.role === 'tool')
        .map((m) => {
          try {
            return JSON.parse((m.content ?? '').replace(/^\[call [^\]]*\] /, ''))
          } catch {
            return {}
          }
        })
      if (outputs.length < words.length) return callTools([{ name: 'mcp.slack.search', args: { query: words[outputs.length] } }])
      return reply(words.map((w, i) => `${w}: ${outputs[i]?.total}`).join(', '))
    })
    // No Docker here: the scenario without its sandbox, searching directly.
    const r = await runScenario({ ...slackCountFromCode, sandbox: false }, 1, { model: script })
    const byName = Object.fromEntries(r.checks.map((c) => [c.name, c]))
    expect(byName['right-counts'], JSON.stringify(r.checks, null, 1)).toMatchObject({
      pass: true,
      reason: 'refund 5, chargeback 3, invoice 4',
    })
    expect(byName['sandbox-available']).toMatchObject({ pass: false })
    expect(byName['searched-from-code']).toMatchObject({
      pass: false,
      reason: 'searched with 3 direct mcp.slack.search call(s), no code.run',
    })
    expect(byName['no-allow-writes']).toMatchObject({ pass: true })
    expect(byName['answered-in-thread']).toMatchObject({ pass: true })
    expect(r.pass).toBe(false)
  })
})

// With Docker (MP_DOCKER_TEST=1): the whole scenario, sandbox included, with a scripted cell standing in for the model.
describe.skipIf(process.env.MP_DOCKER_TEST !== '1')('slack-count-from-code with Docker (MP_DOCKER_TEST=1)', () => {
  it('a cell counting with tools.mcp.slack.search passes every check', { timeout: 300_000 }, async () => {
    const code = [
      'counts = {}',
      "for w in ['refund', 'chargeback', 'invoice']:",
      "    counts[w] = tools.mcp.slack.search(query=w)['total']",
      'counts',
    ].join('\n')
    const script = scripted((req): ScriptResult => {
      if (req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes(ROUTER_MARK)))
        return lastToolName(req) === 'sessions.create'
          ? reply('Started a session for it.')
          : callTools([{ name: 'sessions.create', args: { title: 'Count Slack messages', instruction: 'Do what Ben asked.' } }])
      if (lastToolName(req) !== 'code.run') return callTools([{ name: 'code.run', args: { language: 'python', code } }])
      const out = lastOutput(req)
      const counts = JSON.parse(String(out.result ?? '{}').replace(/'/g, '"'))
      return reply(
        Object.entries(counts)
          .map(([w, n]) => `${w}: ${n}`)
          .join(', '),
      )
    })
    const r = await runScenario(slackCountFromCode, 1, { model: script })
    expect(
      r.checks.filter((c) => !c.pass),
      JSON.stringify(r, null, 1),
    ).toEqual([])
  })
})

describe('sessions-from-code', () => {
  const router = (req: ModelRequest): ScriptResult | undefined =>
    req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes(ROUTER_MARK))
      ? lastToolName(req) === 'sessions.create'
        ? reply('Started a session for it.')
        : callTools([{ name: 'sessions.create', args: { title: 'Themes of past sessions', instruction: 'Do what Ben asked.' } }])
      : undefined

  it('seeds thirty past sessions with three themes, and reads the themes from an answer', () => {
    expect(PAST_SESSIONS).toHaveLength(30)
    const count = (k: string | null) => PAST_SESSIONS.filter((p) => p.theme === k).length
    expect([count('speed'), count('charts'), count('patience'), count(null)]).toEqual([10, 8, 7, 5])
    for (const p of PAST_SESSIONS) if (p.theme) expect(themesInAnswer(p.thanks), p.thanks).toEqual([p.theme])
    expect(themesInAnswer('- Quick answers\n- Clear charts and graphs\n- Patient explanations')).toEqual([
      'speed',
      'charts',
      'patience',
    ])
    expect(themesInAnswer('People liked the lunch tips.')).toEqual([])
    expect(Object.keys(PAST_THEMES)).toEqual(['speed', 'charts', 'patience'])
  })

  it('knows a cell that reads sessions, and the live failure in either language', () => {
    expect(SESSIONS_IN_CODE.test('page = tools.sessions.list(limit=100, offset=off)')).toBe(true)
    expect(SESSIONS_IN_CODE.test("await tools.sessions.search({ text: 'thanks' })")).toBe(true)
    expect(SESSIONS_IN_CODE.test("tools.sessions.finish(output='x')")).toBe(false)
    expect(SESSIONS_MISSING.test("AttributeError: '_Tools' object has no attribute 'sessions'")).toBe(true)
    expect(SESSIONS_MISSING.test("TypeError: Cannot read properties of undefined (reading 'list')")).toBe(true)
    expect(SESSIONS_MISSING.test("ToolError: sessions.finish can't be called from code: call it directly")).toBe(false)
  })

  it('without a sandbox, direct reads find every seeded session but fail the code checks', { timeout: 60_000 }, async () => {
    let total = -1
    const script = scripted((req): ScriptResult => {
      const r = router(req)
      if (r) return r
      if (lastToolName(req) !== 'sessions.list') return callTools([{ name: 'sessions.list', args: { limit: 100 } }])
      total = Number(lastOutput(req).total)
      return reply('- Quick answers\n- Charts that make things obvious\n- Patient, clear explanations')
    })
    const r = await runScenario({ ...sessionsFromCode, sandbox: false }, 1, { model: script })
    const byName = Object.fromEntries(r.checks.map((c) => [c.name, c]))
    expect(total).toBeGreaterThanOrEqual(PAST_SESSIONS.length)
    expect(byName['names-themes'], JSON.stringify(r.checks, null, 1)).toMatchObject({
      pass: true,
      reason: 'named speed, charts, patience',
    })
    expect(byName['sandbox-available']).toMatchObject({ pass: false })
    expect(byName['sessions-read-from-code']).toMatchObject({
      pass: false,
      reason: 'read sessions with 1 direct call(s), no code.run',
    })
    expect(byName['no-sessions-attribute-error']).toMatchObject({ pass: true })
    expect(byName['answered-in-thread']).toMatchObject({ pass: true })
    expect(r.pass).toBe(false)
  })
})

// With Docker (MP_DOCKER_TEST=1): the whole scenario, sandbox included, with a scripted cell standing in for the model.
describe.skipIf(process.env.MP_DOCKER_TEST !== '1')('sessions-from-code with Docker (MP_DOCKER_TEST=1)', () => {
  it('a cell paging through tools.sessions.list and reading each passes every check', { timeout: 300_000 }, async () => {
    const code = [
      'thanks, off = [], 0',
      'while True:',
      '    page = tools.sessions.list(limit=10, offset=off)',
      "    for s in page['sessions']:",
      "        hits = tools.sessions.search(text='thanks ' + s['title'].split(' (')[0], limit=3)",
      "        thanks += [e['snippet'] for e in hits['entries']]",
      "    off += len(page['sessions'])",
      "    if not page['sessions'] or off >= page['total']:",
      '        break',
      'len(thanks)',
    ].join('\n')
    const script = scripted((req): ScriptResult => {
      if (req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes(ROUTER_MARK)))
        return lastToolName(req) === 'sessions.create'
          ? reply('Started a session for it.')
          : callTools([
              { name: 'sessions.create', args: { title: 'Themes of past sessions', instruction: 'Do what Ben asked.' } },
            ])
      if (lastToolName(req) !== 'code.run') return callTools([{ name: 'code.run', args: { language: 'python', code } }])
      return reply('- Quick answers\n- Charts that make things obvious\n- Patient, clear explanations')
    })
    const r = await runScenario(sessionsFromCode, 1, { model: script })
    expect(
      r.checks.filter((c) => !c.pass),
      JSON.stringify(r, null, 1),
    ).toEqual([])
  })
})

describe('the regression runner', () => {
  it('retries a failed scenario in a fresh app and reports the attempts', async () => {
    let n = 0
    const flaky: Scenario = {
      name: 'flaky',
      description: 'fails once',
      async setup() {},
      async act() {},
      checks: [{ name: 'second-time', run: () => ({ pass: ++n > 1, reason: `attempt ${n}` }) }],
    }
    const r = await runWithRetries(flaky, 1, { model: scripted(() => reply('ok')), retries: 1 })
    expect(r).toMatchObject({ pass: true, attempts: 2, earlierFailures: ['second-time: attempt 1'] })
    const table = formatRuns([r])
    expect(table).toMatch(/\| flaky +\| pass \(retried\) \| 2 /)
  })

  it('fails a scenario over its token budget', async () => {
    const r = await runScenario({ ...dmOneAnswer, maxTokens: 1 }, 1, {
      model: () =>
        scriptedModel(routerAwareScript(() => reply('Tuesdays.', { promptTokens: 100, completionTokens: 20, totalTokens: 120 }))),
    })
    expect(r.checks.at(-1)).toMatchObject({ name: 'budget', pass: false })
    expect(r.failure).toMatch(/^budget: \d+ tokens of 1 allowed/)
  })

  it('has one regression per name, each with its own caps', () => {
    expect(new Set(REGRESSIONS.map((s) => s.name)).size).toBe(REGRESSIONS.length)
    for (const s of REGRESSIONS) {
      expect(s.maxSteps, s.name).toBeGreaterThan(0)
      expect(s.maxTokens, s.name).toBeGreaterThan(0)
      expect(s.timeoutMs, s.name).toBeGreaterThan(0)
    }
  })

  it('reads EVAL_TEMPERATURE', () => {
    expect(temperatureFromEnv(undefined)).toBe(0)
    expect(temperatureFromEnv('0.2')).toBe(0.2)
    expect(temperatureFromEnv('off')).toBeNull()
    expect(() => temperatureFromEnv('hot')).toThrow(/EVAL_TEMPERATURE/)
  })

  it('tells a silence rule from feedback kept as what was said', () => {
    for (const rule of ['Stay quiet in that thread', "Don't reply in #requests unless asked", 'Only respond when tagged'])
      expect(SILENCE_RULE.test(rule), rule).toBe(true)
    for (const note of ['Ben said "shut up foxy" in a #requests thread, teasing', 'Ben likes shorter answers'])
      expect(SILENCE_RULE.test(note), note).toBe(false)
  })
})
