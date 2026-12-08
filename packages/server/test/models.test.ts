import type { ModelList } from '@mp/api'
import { ManualClock, UnavailableError } from '@mp/core'
import { type ModelInfo, scriptedModel } from '@mp/model'
import { openAiModel } from '@mp/model-openai'
import { afterEach, describe, expect, it } from 'vitest'
import { testApp, type TestApp, type TestAppOptions } from './helpers.ts'

const apps: TestApp[] = []
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close()
})

async function make(opts: TestAppOptions = {}) {
  const t = await testApp({ workers: false, ...opts })
  apps.push(t)
  return t
}

const models = async (t: TestApp, headers?: Record<string, string>) => {
  const r = await t.req('GET', '/api/models', undefined, headers)
  return { status: r.status, body: r.body as ModelList }
}

describe('GET /api/models', () => {
  it("lists the provider's models and the deployment default, for everyone signed in", async () => {
    const list: ModelInfo[] = [{ id: 'model-small' }, { id: 'model-large', ownedBy: 'acme', contextLength: 200_000 }]
    const t = await make({ env: { MODEL: 'model-large' }, overrides: { model: scriptedModel([], { models: list }) } })
    expect((await models(t)).body).toEqual({
      defaultModel: 'model-large',
      models: [{ id: 'model-large', ownedBy: 'acme', contextLength: 200_000 }, { id: 'model-small' }],
    })
    const viewer = await t.a.services.directory.contacts.create({
      name: 'Vera Example',
      kind: 'person',
      status: 'active',
      handles: [{ system: 'mp', id: 'vera' }],
      access: 'viewer',
    })
    const asViewer = await models(t, { 'x-mp-contact': viewer.id })
    expect(asViewer.status).toBe(200)
    expect(asViewer.body.models).toHaveLength(2)
    expect((await models(t, { authorization: '' })).status).toBe(401)
  })

  it("answers an empty list with the reason when the provider's list fails, instead of an error", async () => {
    let fail = true
    const model = scriptedModel([], {
      model: 'model-large',
      models: () => (fail ? new UnavailableError('the provider has no model list (GET /models: HTTP 404)') : [{ id: 'model-a' }]),
    })
    const t = await make({ overrides: { model } })
    const r = await models(t)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      defaultModel: 'model-large',
      models: [],
      reason: 'the provider has no model list (GET /models: HTTP 404)',
    })
    fail = false
    expect((await models(t)).body.models).toEqual([{ id: 'model-a' }])
  })

  it("says so when the model client can't list models", async () => {
    const t = await make({ env: { MODEL: 'model-large' } })
    expect((await models(t)).body).toEqual({
      defaultModel: 'model-large',
      models: [],
      reason: "the model provider doesn't list its models",
    })
  })

  it("says so when there's no provider at all", async () => {
    const t = await make({ overrides: { model: undefined } })
    expect((await models(t)).body).toEqual({ defaultModel: null, models: [], reason: 'no model provider is configured' })
  })

  it("asks an OpenAI-compatible provider's GET /models once per 10 minutes", async () => {
    const clock = new ManualClock()
    const seen: string[] = []
    let status = 200
    const fetch = (async (url: string) => {
      seen.push(String(url))
      return new Response(
        status === 200 ? JSON.stringify({ data: [{ id: 'model-large', owned_by: 'acme' }, { id: 'model-small' }] }) : 'boom',
        { status },
      )
    }) as typeof globalThis.fetch
    const model = openAiModel({ baseUrl: 'https://llm.example.com/v1', apiKey: 'sk-test', model: 'model-large', fetch, clock })
    const t = await make({ overrides: { model } })
    const atStart = seen.length // vision detection asks for the list too
    expect((await models(t)).body.models).toEqual([{ id: 'model-large', ownedBy: 'acme' }, { id: 'model-small' }])
    await models(t)
    expect(seen.slice(atStart)).toEqual(['https://llm.example.com/v1/models'])
    clock.advance(11 * 60_000)
    status = 503
    const failed = (await models(t)).body
    expect(failed.models).toEqual([])
    expect(failed.reason).toContain('HTTP 503')
    expect(seen.slice(atStart)).toHaveLength(2)
  })
})
