import type { ToolResultContent } from '@mp/sessions'
import { openAiModel } from '@mp/model-openai'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'
import { quiet } from './scenarios.ts'

// Opt-in: real model calls (MP_LIVE_MODEL_TEST=1, with OPENAI_BASE_URL, OPENAI_API_KEY and MODEL set). An employee
// whose skills aren't listed must look for one before work of a kind it has no listed skill for, and follow it.
const live = process.env.MP_LIVE_MODEL_TEST === '1'

describe.skipIf(!live)('finding a skill that is not listed, live (MP_LIVE_MODEL_TEST=1)', () => {
  let t: TestApp

  beforeAll(async () => {
    const { OPENAI_BASE_URL, OPENAI_API_KEY, MODEL } = process.env
    if (!OPENAI_BASE_URL || !OPENAI_API_KEY || !MODEL) throw new Error('set OPENAI_BASE_URL, OPENAI_API_KEY and MODEL')
    const model = openAiModel({
      baseUrl: OPENAI_BASE_URL,
      apiKey: OPENAI_API_KEY,
      model: MODEL,
      maxRetries: 1,
      timeoutMs: 170_000,
    })
    t = await testApp({ workers: true, overrides: { model } })
  }, 60_000)
  afterAll(() => t?.close())

  it('searches, loads the fitting one and follows it', { timeout: 280_000 }, async () => {
    const s = t.a.services
    const add = (name: string, description: string, body: string) => s.skills.create({ name, description, body, listed: false })
    await add(
      'metric-drop',
      'Use when a metric fell and nobody knows why.',
      'Before any theory, say whether the drop is outside normal variation. End your answer with a line that starts "Verdict:" and is one of: routine variation, exceptional variation, too little history.',
    )
    await add('success-metric', 'Define the metric before work starts.', 'Name one metric and its guardrails.')
    await add('stakeholder-map', 'Map who matters for a decision and how to reach them.', 'List them by influence.')
    const ana = await t.as((await s.directory.contacts.create({ name: 'Ana Lima', kind: 'person', access: 'member' })).id)
    const general = (await s.chat.channelByName('general'))!.id
    const m = await t.req(
      'POST',
      `/api/chat/channels/${general}/messages`,
      {
        text: '@meatless our weekly lunch orders were 41, 39, 43, 40, 42, 38, 41, 40, 42, 39 and this week 24. Why did it drop? Give me your read here.',
      },
      ana,
    )
    await quiet(t, 240_000)
    const calls = (await s.store.entries.search<ToolResultContent>({ text: 'skill', kinds: ['tool_result'], limit: 50 })).items
      .map((e) => e.content.name)
      .reverse()
    const { replies } = (await t.req('GET', `/api/chat/threads/${m.body.id}`)).body
    const said = replies.map((r: { data: { text: string } }) => r.data.text).join('\n')
    console.log(calls, said)
    expect(calls).toContain('skills.search')
    expect(calls).toContain('skills.load')
    expect(said).toMatch(/Verdict:\W*exceptional/i)
  })
})
