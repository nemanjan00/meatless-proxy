/**
 * Files on merge requests through the composition root (src/integrations/git-host-files.ts): GitLab's upload_file and
 * comment_with_files upload the employee's own files to the project and comment with them; GitHub's
 * comment_with_files links them on the Files page. Someone else's files (shared with the employee) are refused, and
 * nothing but uploads and a comment is ever sent. The APIs are a `fetch` stub that records every call.
 */
import { type Json, silentLogger, systemClock } from '@mp/core'
import { encodeContent, solidPng } from '@mp/files'
import type { ToolContext } from '@mp/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestApp, testApp } from './helpers.ts'

const GITLAB_URL = 'https://gitlab.test'
const GITHUB_URL = 'https://github.test'
const PUBLIC_URL = 'https://vegan.example.com'

interface Call {
  method: string
  path: string
  token: string | null
  body: any
  /** A multipart upload's file: its name, type and size. */
  file?: { name: string; type: string; size: number }
}

function fakeHosts() {
  const calls: Call[] = []
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
  let id = 100
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const headers = new Headers(init.headers)
    const method = (init.method ?? 'GET').toUpperCase()
    let body: any = null
    let file: Call['file']
    if (init.body instanceof FormData) {
      const f = init.body.get('file') as File
      file = { name: f.name, type: f.type, size: f.size }
    } else if (typeof init.body === 'string') body = JSON.parse(init.body)
    if (url.origin === GITLAB_URL) {
      const path = url.pathname.replace(/^\/api\/v4/, '')
      calls.push({ method, path, token: headers.get('private-token'), body, ...(file ? { file } : {}) })
      if (method === 'POST' && /^\/projects\/[^/]+\/uploads$/.test(path) && file) {
        const u = `/uploads/abc${id++}/${file.name}`
        return json({ id: id++, alt: file.name, url: u, full_path: `/-/project/42${u}`, markdown: `![${file.name}](${u})` }, 201)
      }
      if (method === 'POST' && /^\/projects\/[^/]+\/merge_requests\/\d+\/notes$/.test(path))
        return json({ id: id++, body: body.body, author: { username: 'billing-bot' } }, 201)
      return json({ message: '404 Not found' }, 404)
    }
    if (url.origin === GITHUB_URL) {
      const path = url.pathname.replace(/^\/api\/v3/, '')
      calls.push({ method, path, token: headers.get('authorization'), body })
      const m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(path)
      if (method === 'POST' && m)
        return json({ id: id++, body: body.body, html_url: `${GITHUB_URL}/${m[1]}/pull/${m[2]}#issuecomment-1` }, 201)
      return json({ message: 'Not Found' }, 404)
    }
    throw new Error(`unexpected fetch ${url.href}`)
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

const ctxOf = (employeeId: string): ToolContext => ({
  employeeId,
  sessionId: 'ses_test',
  runId: 'run_test',
  callId: 'call_test',
  idempotencyKey: 'run_test:1:call_test',
  secrets: {},
  signal: new AbortController().signal,
  logger: silentLogger,
  clock: systemClock,
  emit() {},
})

describe('screenshots and videos on merge requests', () => {
  let t: TestApp
  const api = fakeHosts()
  let ana: string
  let bo: string
  const png = solidPng(4, 3, [0, 128, 255, 255])
  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 1, 2])

  beforeAll(async () => {
    t = await testApp({
      env: { PUBLIC_URL },
      overrides: { integrations: { fetch: api.fetch, baseUrls: { gitlab: GITLAB_URL, github: GITHUB_URL } } },
    })
    const s = t.a.services
    ana = (await s.directory.employees.create({ name: 'Ana Bot', toolAllow: ['**'] })).id
    bo = (await s.directory.employees.create({ name: 'Bo Bot', toolAllow: ['**'] })).id
    const emp = (id: string) => ({ type: 'employee' as const, id })
    await s.secrets.set('GITLAB_TOKEN', 'glpat-ana', emp(ana))
    await s.secrets.set('GITLAB_WEBHOOK_SECRET', 'gl-hook', { type: 'global' })
    await s.secrets.set('GITHUB_TOKEN', 'ghp-ana', emp(ana))
    await s.secrets.set('GITHUB_WEBHOOK_SECRET', 'gh-hook', { type: 'global' })
    const img = encodeContent(png)
    await s.files.write(ana, '/captures/2026-12-09-login/step-03-after.png', img.content, { encoding: img.encoding })
    const vid = encodeContent(webm)
    await s.files.write(ana, '/captures/2026-12-09-login/demo.webm', vid.content, { encoding: vid.encoding })
    // Bo's private screenshot, shared with Ana for reading: still not hers to post.
    await s.files.write(bo, '/private/secret.png', img.content, { encoding: img.encoding })
    await s.files.share(bo, '/private', (await s.files.contactOf(ana))!, 'read')
  })
  afterAll(async () => {
    await t?.close()
  })

  it('gitlab comment_with_files uploads each file to the project and posts one comment showing them', async () => {
    api.calls.splice(0)
    const r = await t.a.services.tools.execute(
      'mcp.gitlab.comment_with_files',
      {
        project: 'acme/web',
        iid: 12,
        body: '**Before / after** of the login page',
        files: ['/captures/2026-12-09-login/step-03-after.png', '/files/captures/2026-12-09-login/demo.webm'],
      },
      ctxOf(ana),
    )
    expect(r.isError, JSON.stringify(r.output)).toBeFalsy()
    const out = r.output as { noteId: number; files: { path: string; markdown: string }[] }
    expect(out.files.map((f) => f.path)).toEqual([
      '/captures/2026-12-09-login/step-03-after.png',
      '/captures/2026-12-09-login/demo.webm',
    ])
    // Two uploads with Ana's token and the files' real types, then the comment; nothing else.
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /projects/acme%2Fweb/uploads',
      'POST /projects/acme%2Fweb/uploads',
      'POST /projects/acme%2Fweb/merge_requests/12/notes',
    ])
    expect(api.calls.every((c) => c.token === 'glpat-ana')).toBe(true)
    expect(api.calls[0]!.file).toEqual({ name: 'step-03-after.png', type: 'image/png', size: png.length })
    expect(api.calls[1]!.file).toMatchObject({ name: 'demo.webm', type: 'video/webm', size: webm.length })
    const note = api.calls[2]!.body.body as string
    expect(note).toContain('**Before / after** of the login page')
    expect(note).toContain(out.files[0]!.markdown)
    expect(note).toContain(out.files[1]!.markdown)
  })

  it('gitlab upload_file returns the Markdown for one file', async () => {
    api.calls.splice(0)
    const r = await t.a.services.tools.execute(
      'mcp.gitlab.upload_file',
      { project: 42, path: '/captures/2026-12-09-login/demo.webm' },
      ctxOf(ana),
    )
    expect(r.isError).toBeFalsy()
    expect(r.output).toMatchObject({ name: 'demo.webm', markdown: expect.stringMatching(/^!\[demo\.webm\]\(\/uploads\//) })
    expect(api.calls.map((c) => c.path)).toEqual(['/projects/42/uploads'])
  })

  it('refuses files that are not the employee’s own, missing ones, and bad calls, before sending anything', async () => {
    api.calls.splice(0)
    const run = (name: string, args: Json, who = ana) => t.a.services.tools.execute(name, args, ctxOf(who))
    const shared = await run('mcp.gitlab.comment_with_files', {
      project: 42,
      iid: 12,
      body: 'x',
      files: ['/captures/2026-12-09-login/step-03-after.png', `/shared/${bo}/private/secret.png`],
    })
    expect(shared).toMatchObject({ isError: true, output: { error: 'denied' } })
    expect(JSON.stringify(shared.output)).toMatch(/only your own files/)
    const viaWork = await run('mcp.gitlab.upload_file', { project: 42, path: `/work/shared/${bo}/private/secret.png` })
    expect(viaWork).toMatchObject({ isError: true, output: { error: 'denied' } })
    const gh = await run('mcp.github.comment_with_files', {
      repo: 'acme/web',
      number: 7,
      body: 'x',
      files: [`/shared/${bo}/private/secret.png`],
    })
    expect(gh).toMatchObject({ isError: true, output: { error: 'denied' } })
    const missing = await run('mcp.gitlab.comment_with_files', { project: 42, iid: 12, body: 'x', files: ['/nope.png'] })
    expect(missing).toMatchObject({ isError: true, output: { error: 'not_found' } })
    const tooMany = await run('mcp.gitlab.comment_with_files', {
      project: 42,
      iid: 12,
      body: 'x',
      files: Array.from({ length: 11 }, () => '/captures/2026-12-09-login/demo.webm'),
    })
    expect(tooMany.isError).toBe(true)
    expect((await run('mcp.gitlab.comment_with_files', { project: 42, iid: 12, body: 'x', files: [] })).isError).toBe(true)
    // Bo has no GitLab token.
    expect((await run('mcp.gitlab.upload_file', { project: 42, path: '/private/secret.png' }, bo)).isError).toBe(true)
    expect(api.calls).toEqual([])
  })

  it('github comment_with_files links the files on the Files page, since GitHub takes no attachments', async () => {
    api.calls.splice(0)
    const r = await t.a.services.tools.execute(
      'mcp.github.comment_with_files',
      {
        repo: 'acme/web',
        number: 7,
        body: 'Before / after',
        files: ['/captures/2026-12-09-login/step-03-after.png', '/captures/2026-12-09-login/demo.webm'],
      },
      ctxOf(ana),
    )
    expect(r.isError, JSON.stringify(r.output)).toBeFalsy()
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /repos/acme/web/issues/7/comments'])
    expect(api.calls[0]!.token).toBe('Bearer ghp-ana')
    const body = api.calls[0]!.body.body as string
    expect(body).toContain(`(${PUBLIC_URL}/files/${ana}/captures/2026-12-09-login/step-03-after.png) (image,`)
    expect(body).toContain(`(${PUBLIC_URL}/files/${ana}/captures/2026-12-09-login/demo.webm) (video,`)
    expect(body).toMatch(/vegan\.example\.com: GitHub can't take attachments/)
    expect(r.output).toMatchObject({ url: expect.stringContaining('/pull/7') })
  })
})
