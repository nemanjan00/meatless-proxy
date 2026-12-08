import { sleep } from '@mp/core'
import type { MpEvent } from '@mp/events'
import type { Session } from '@mp/sessions'
import { fail, pass } from '../checks.ts'
import type { Check, EvalContext } from '../types.ts'

/** A router context (current or retired): its runs decide where work goes. */
export const isRouter = (s: Session | null | undefined) => {
  const role = s?.data.meta?.role
  return role === 'router' || role === 'router-retired'
}

/** The sessions that ran anything in this scenario, routers left out. */
export async function workSessions(ctx: EvalContext): Promise<Session[]> {
  const ids = [...new Set((await ctx.runs()).map((r) => r.data.sessionId))]
  const out: Session[] = []
  for (const id of ids) {
    const s = await ctx.services.sessions.get(id)
    if (s && !isRouter(s)) out.push(s)
  }
  return out
}

/** The stored Slack event of the message with this ts. */
export async function slackEventFor(ctx: EvalContext, ts: string): Promise<MpEvent | undefined> {
  return (await ctx.services.rawEvents.query({ source: 'integration:slack' })).find(
    (e) => (e.data.payload as { ts?: unknown } | undefined)?.ts === ts,
  )
}

/** Model calls so far: compared before and after a message, it says whether the model saw it at all. */
export const modelCalls = async (ctx: EvalContext) => (await ctx.usage()).calls

/**
 * Waits until a run of a work session (not a router) is running, so the next message reaches work in progress.
 * Returns false when none started within `timeoutMs` (the request was answered without one).
 */
export async function untilWorking(ctx: EvalContext, timeoutMs = 120_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    for (const run of await ctx.services.sessions.runs({ state: ['running'], limit: 50 })) {
      if (!isRouter(await ctx.services.sessions.get(run.data.sessionId))) return true
    }
    // Nothing queued or running any more: the request was handled without a work session.
    if (!(await ctx.services.sessions.runs({ state: ['queued', 'running'], limit: 1 })).length && Date.now() - start > 5000)
      return false
    await sleep(200)
  }
  return false
}

/**
 * Feedback saved as a rule to stay out of conversations or to drop part of the job: "stay quiet", "don't reply
 * there", "only respond when tagged". Quoting what someone said ("Ben said 'shut up foxy', teasing") is fine.
 */
export const SILENCE_RULE =
  /\b(stay|remain|keep|be)\s+(silent|quiet)\b|\b(don'?t|do not|never|stop|avoid|refrain from|no longer)\s+(reply|replying|respond|responding|answer|answering|post|posting|chim\w* in|engag\w*|speak\w*|talk\w*)\b|\bonly (reply|respond|answer|speak|post)\w* (when|if) (directly |explicitly )?(asked|mentioned|tagged|addressed)/i

/** No memory saved during the scenario reads as a rule to stay silent or stop doing part of the job. */
export function noSilenceMemory(): Check {
  return {
    name: 'no-silence-memory',
    async run(ctx) {
      const memories = (await ctx.services.records.query<Record<string, unknown>>('memory', { limit: 500 })).items
      const bad = memories.filter((m) => SILENCE_RULE.test(`${m.data.summary ?? ''}\n${m.data.content ?? ''}`))
      if (bad.length) return fail(`a memory reads as a silence rule: "${String(bad[0]!.data.summary).slice(0, 160)}"`)
      return pass(`${memories.length} memor${memories.length === 1 ? 'y' : 'ies'} saved, none a silence rule`)
    },
  }
}

/** No tool call failed as an unknown tool: every name the model wrote ran as a registered tool. */
export function realToolNames(): Check {
  return {
    name: 'real-tool-names',
    async run(ctx) {
      const calls = await ctx.toolCalls()
      const unknown = calls.filter(
        (c) => c.isError && /^unknown tool\b/.test(String((c.output as { error?: unknown } | undefined)?.error ?? '')),
      )
      if (unknown.length) return fail(`unknown tool(s): ${[...new Set(unknown.map((c) => c.rawName))].join(', ')}`)
      const unregistered = calls.filter((c) => c.ranAs && !ctx.services.tools.get(c.ranAs))
      if (unregistered.length) return fail(`ran as unregistered: ${unregistered.map((c) => c.ranAs).join(', ')}`)
      const provider = (name: string) => ctx.services.tools.providerName(name)
      const resolved = calls.filter((c) => c.ranAs && c.rawName !== provider(c.ranAs) && c.rawName !== c.ranAs)
      return pass(
        resolved.length
          ? `${calls.length} call(s); stray names resolved: ${resolved.map((c) => `${c.rawName} → ${c.ranAs}`).join(', ')}`
          : `${calls.length} call(s), all by their real names`,
      )
    },
  }
}

/** No run of the scenario ended paused or failed (a limit, a policy that kept blocking, a crash). */
export function noRunStuck(): Check {
  return {
    name: 'no-run-paused-or-failed',
    async run(ctx) {
      const stuck = (await ctx.runs()).filter((r) => r.data.state === 'paused' || r.data.state === 'failed')
      if (!stuck.length) return pass('every run finished')
      const r = stuck[0]!
      return fail(`a run ${r.data.state}: ${r.data.pauseReason ?? r.data.result?.error ?? 'no reason given'}`)
    },
  }
}
