import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  REGRESSIONS,
  buildReport,
  describeModelEnv,
  formatRuns,
  loadModelEnv,
  runEvals,
  temperatureFromEnv,
  writeResults,
  type ScenarioRun,
} from '../src/index.ts'

// Opt-in: the regression suite against the real model (MP_LIVE_MODEL_TEST=1, with OPENAI_BASE_URL, OPENAI_API_KEY
// and MODEL in the environment, or in the .env file DOTENV_PATH names). `npm run evals` runs it; CI runs it before
// the image is published. One scenario per behaviour that failed live; see packages/evals/README.md#regression-suite.
//
// EVAL_ONLY=a,b       only these scenarios
// EVAL_CONCURRENCY=3  scenarios at once
// EVAL_RETRIES=1      a failed scenario is tried again this many times, in a fresh app
// EVAL_TEMPERATURE=0  a number, or `off` for a model that takes none
const live = process.env.MP_LIVE_MODEL_TEST === '1'

const int = (v: string | undefined, def: number) => {
  const n = v === undefined || v === '' ? def : Number(v)
  if (!Number.isInteger(n) || n < 0) throw new Error(`expected a whole number, got ${v}`)
  return n
}
const only = (process.env.EVAL_ONLY ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const selected = only.length ? REGRESSIONS.filter((s) => only.includes(s.name)) : REGRESSIONS
// Every scenario's own time cap, run one after another, with each retry: the most the suite can take.
const worstCaseMs = selected.reduce((a, s) => a + (s.timeoutMs ?? 240_000) + 60_000, 0) * (1 + int(process.env.EVAL_RETRIES, 1))

describe.skipIf(!live)('regression suite, live (MP_LIVE_MODEL_TEST=1)', () => {
  const runs = new Map<string, ScenarioRun>()

  beforeAll(async () => {
    // From the environment, or a .env file only when DOTENV_PATH names one (never one found by looking upwards).
    const modelEnv = loadModelEnv({ env: process.env, path: process.env.DOTENV_PATH ?? null })
    if (!modelEnv) throw new Error('set OPENAI_BASE_URL, OPENAI_API_KEY and MODEL (or DOTENV_PATH) for the live regression suite')
    const unknown = only.filter((n) => !REGRESSIONS.some((s) => s.name === n))
    if (unknown.length) throw new Error(`EVAL_ONLY names unknown scenarios: ${unknown.join(', ')}`)
    // In CI only the model's name: the provider's address is a secret there, and job summaries are public.
    const model = process.env.CI ? modelEnv.MODEL : describeModelEnv(modelEnv)
    const startedAt = new Date().toISOString()
    console.log(`regression suite: ${selected.length} scenario(s) on ${model}`)
    const results = await runEvals({
      scenarios: selected,
      modelEnv,
      modelOptions: { temperature: temperatureFromEnv(process.env.EVAL_TEMPERATURE), maxRetries: 1 },
      retries: int(process.env.EVAL_RETRIES, 1),
      concurrency: Math.max(1, int(process.env.EVAL_CONCURRENCY, 3)),
      onResult: (r) =>
        console.log(
          `  ${r.pass ? 'pass' : 'FAIL'} ${r.scenario} (${(r.durationMs / 1000).toFixed(1)} s, ${r.tokens} tokens, ${r.attempts ?? 1} attempt(s))${r.failure ? `: ${r.failure}` : ''}`,
        ),
    })
    for (const r of results) runs.set(r.scenario, r)
    const report = buildReport(results, { startedAt, finishedAt: new Date().toISOString(), model, repeat: 1 })
    const table = formatRuns(results)
    const totals = `${report.totals.passed}/${report.totals.runs} passed, ${report.totals.tokens} tokens (${report.totals.cachedTokens} cached)${report.totals.costUsd ? `, $${report.totals.costUsd.toFixed(4)}` : ''}`
    console.log(`\n${table}\n\n${totals}`)
    const path = writeResults(process.env.EVAL_RESULTS_DIR ?? fileURLToPath(new URL('../results', import.meta.url)), report)
    console.log(`results: ${path}`)
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Regression suite (${model})\n\n${table}\n\n${totals}\n`)
  }, worstCaseMs)

  for (const scenario of selected) {
    it(scenario.name, () => {
      const r = runs.get(scenario.name)
      expect(r, 'the scenario did not run').toBeDefined()
      const checks = r!.checks.map((c) => `${c.pass ? 'ok  ' : 'FAIL'} ${c.name}: ${c.reason}`).join('\n')
      expect(r!.pass, `${r!.failure}\n${checks}`).toBe(true)
    })
  }
})
