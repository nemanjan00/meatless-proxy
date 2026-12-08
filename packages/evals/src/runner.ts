import { randomBytes } from 'node:crypto'
import { errorMessage } from '@mp/core'
import type { ModelClient } from '@mp/model'
import { startEvalApp, type EvalAppOptions } from './app.ts'
import type { ModelEnv } from './env.ts'
import type { EvalModelOptions } from './model.ts'
import type { CheckResult, Scenario } from './types.ts'

/** One scenario run once, in its own app. */
export interface ScenarioRun {
  scenario: string
  /** 1-based repetition. */
  iteration: number
  pass: boolean
  checks: (CheckResult & { name: string })[]
  /** Why it failed: the first failing check, or the error. */
  failure?: string
  /** Setup, act or settle failed (the checks still ran, when the app got that far). */
  error?: string
  tokens: number
  /** Prompt tokens the provider served from its cache (part of `tokens`). */
  cachedTokens: number
  costUsd: number
  modelCalls: number
  /** From the request to the runs settling. */
  durationMs: number
  /** Attempts it took (1, or more when `retries` re-ran a failure); the numbers above are the last attempt's. */
  attempts?: number
  /** The failures of earlier attempts, when a retry passed or failed again. */
  earlierFailures?: string[]
}

export interface RunOptions {
  scenarios: Scenario[]
  /** Only these scenario names. Unknown names are an error. */
  only?: string[]
  /** Runs per scenario (default 1). */
  repeat?: number
  /** A fresh model client per run (unit tests: a scripted model). Otherwise `modelEnv` is used. */
  model?: (scenario: Scenario, iteration: number) => ModelClient
  modelEnv?: ModelEnv | null
  /** Temperature and provider retries for the real model. */
  modelOptions?: EvalModelOptions
  /** Settle timeout per scenario (ms), unless the scenario sets its own. */
  timeoutMs?: number
  /** Scenarios run at the same time (default 1). */
  concurrency?: number
  maxSteps?: number
  /** Most tokens a scenario may spend (unless it sets its own `maxTokens`); more fails it. Default: no cap. */
  maxTokens?: number
  /** A failed run is tried again this many times, in a fresh app (default 0). */
  retries?: number
  /** Called after each run, e.g. to print progress. */
  onResult?: (r: ScenarioRun) => void
  /** Wall-clock source (tests). */
  now?: () => number
}

/**
 * App settings for a scenario with code.run's sandbox: Docker on, a container prefix of its own (so runs at once and
 * a deployment on the same daemon never touch each other's containers), and no network for the sandbox.
 */
export function sandboxEnv(): Record<string, string> {
  return {
    DOCKER_ENABLED: '1',
    SANDBOX_ENABLED: '1',
    DOCKER_NAME_PREFIX: `mp-ev${randomBytes(2).toString('hex')}-`,
    DEFAULT_NETWORK: 'none',
  }
}

/** The scenarios `only` selects, in suite order. */
export function selectScenarios(all: Scenario[], only?: string[]): Scenario[] {
  if (!only?.length) return all
  const names = new Set(all.map((s) => s.name))
  const unknown = only.filter((n) => !names.has(n))
  if (unknown.length) throw new Error(`unknown scenario(s): ${unknown.join(', ')}; known: ${[...names].join(', ')}`)
  return all.filter((s) => only.includes(s.name))
}

/** Runs one scenario once: a fresh app, setup, act, settle, then every check. Never throws. */
export async function runScenario(
  scenario: Scenario,
  iteration: number,
  opts: Omit<RunOptions, 'scenarios' | 'only' | 'repeat' | 'onResult' | 'retries'> = {},
): Promise<ScenarioRun> {
  const now = opts.now ?? Date.now
  const result: ScenarioRun = {
    scenario: scenario.name,
    iteration,
    pass: false,
    checks: [],
    tokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    modelCalls: 0,
    durationMs: 0,
  }
  const maxSteps = scenario.maxSteps ?? opts.maxSteps
  const appOpts: EvalAppOptions = {
    ...(opts.model ? { model: opts.model(scenario, iteration) } : { modelEnv: opts.modelEnv ?? null }),
    ...(opts.modelOptions ? { modelOptions: opts.modelOptions } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(scenario.env || scenario.sandbox ? { env: { ...(scenario.sandbox ? sandboxEnv() : {}), ...scenario.env } } : {}),
    ...(scenario.realGit ? { realGit: true } : {}),
  }
  const maxTokens = scenario.maxTokens ?? opts.maxTokens
  let app: Awaited<ReturnType<typeof startEvalApp>> | null = null
  try {
    app = await startEvalApp(appOpts)
    const ctx = app.ctx
    await scenario.setup(ctx)
    const started = now()
    try {
      await scenario.act(ctx)
      await ctx.settle(scenario.timeoutMs ?? opts.timeoutMs)
    } catch (e) {
      result.error = errorMessage(e)
    }
    result.durationMs = now() - started
    for (const check of scenario.checks) {
      try {
        const r = await check.run(ctx)
        result.checks.push({ name: check.name, pass: r.pass, reason: r.reason })
      } catch (e) {
        result.checks.push({ name: check.name, pass: false, reason: `check threw: ${errorMessage(e)}` })
      }
    }
    const u = await ctx.usage()
    result.tokens = u.totalTokens
    result.cachedTokens = u.cachedTokens
    result.costUsd = u.costUsd
    result.modelCalls = u.calls
    if (maxTokens !== undefined)
      result.checks.push({
        name: 'budget',
        pass: u.totalTokens <= maxTokens,
        reason: `${u.totalTokens} tokens of ${maxTokens} allowed`,
      })
  } catch (e) {
    result.error = errorMessage(e)
  } finally {
    await app?.close()
  }
  const failed = result.checks.find((c) => !c.pass)
  const expected = scenario.checks.length + (maxTokens !== undefined ? 1 : 0)
  result.pass = !result.error && result.checks.length === expected && !failed
  if (!result.pass) result.failure = result.error ?? (failed ? `${failed.name}: ${failed.reason}` : 'no checks ran')
  return result
}

/** Runs a scenario, and again up to `retries` times while it fails. Returns the last attempt, with the earlier failures. */
export async function runWithRetries(
  scenario: Scenario,
  iteration: number,
  opts: Omit<RunOptions, 'scenarios' | 'only' | 'repeat' | 'onResult'> = {},
): Promise<ScenarioRun> {
  const retries = Math.max(0, Math.floor(opts.retries ?? 0))
  const earlier: string[] = []
  for (let attempt = 1; ; attempt++) {
    const r = await runScenario(scenario, iteration, opts)
    if (r.pass || attempt > retries) {
      if (attempt > 1 || retries > 0) r.attempts = attempt
      if (earlier.length) r.earlierFailures = earlier
      return r
    }
    earlier.push(r.failure ?? 'failed')
  }
}

/** Runs every selected scenario `repeat` times, each in its own app, and returns the runs in suite order. */
export async function runEvals(opts: RunOptions): Promise<ScenarioRun[]> {
  const scenarios = selectScenarios(opts.scenarios, opts.only)
  const repeat = Math.max(1, Math.floor(opts.repeat ?? 1))
  const jobs = scenarios.flatMap((s) => Array.from({ length: repeat }, (_, i) => ({ s, i: i + 1 })))
  const results: ScenarioRun[] = new Array(jobs.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const j = next++
      if (j >= jobs.length) return
      const { s, i } = jobs[j]!
      const r = await runWithRetries(s, i, opts)
      results[j] = r
      opts.onResult?.(r)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 1, jobs.length)) }, worker))
  return results
}
