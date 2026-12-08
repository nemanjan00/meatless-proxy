import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * scripts/deploy-guard.sh against a fake deep health check, with DRY_RUN=1 (the docker commands are printed,
 * not run). The script needs bash, curl and node, as on a swarm manager or a CI runner.
 */

const SCRIPT = join(import.meta.dirname, '../../../scripts/deploy-guard.sh')

const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
})

/** Serves `/health` from `answers` in turn (the last one repeats), and records posts to `/slack`. */
async function fake(answers: { status: number; revision?: string; problems?: string[] }[]) {
  const slack: string[] = []
  let n = 0
  const server = createServer((req, res) => {
    if (req.url === '/slack') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        slack.push(JSON.parse(body).text)
        res.end('ok')
      })
      return
    }
    const a = answers[Math.min(n++, answers.length - 1)]!
    res.writeHead(a.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: a.status === 200, revision: a.revision ?? null, problems: a.problems ?? [] }))
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, slack }
}

function guard(env: Record<string, string>): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'bash',
      [SCRIPT],
      {
        env: {
          PATH: process.env.PATH,
          DRY_RUN: '1',
          SERVICE: 'stack_app',
          INTERVAL_S: '0.05',
          WATCH_S: '1',
          MAX_FAILURES: '2',
          START_TIMEOUT_S: '2',
          ...env,
        },
        timeout: 15_000,
      },
      (err, _out, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 99) : 0, stderr }),
    )
  })
}

describe('deploy-guard.sh', () => {
  it('stays when the new version is healthy, after it reports the expected revision', async () => {
    const { base, slack } = await fake([
      { status: 200, revision: 'old' },
      { status: 200, revision: 'new' },
    ])
    const r = await guard({
      HEALTH_URL: `${base}/health`,
      IMAGE: 'registry.example.com/app:new',
      EXPECT_REVISION: 'new',
      SLACK_WEBHOOK_URL: `${base}/slack`,
      NOTIFY_SUCCESS: '1',
    })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain(
      'dry run: docker service update --detach=false --with-registry-auth --image registry.example.com/app:new stack_app',
    )
    expect(r.stderr).not.toContain('rolling back')
    expect(slack).toEqual([expect.stringContaining('Deployed stack_app')])
  })

  it('rolls back and posts to Slack when health keeps failing', async () => {
    const { base, slack } = await fake([{ status: 200 }, { status: 503, problems: ['40 errors logged in 5 min (max 25)'] }])
    const r = await guard({
      HEALTH_URL: `${base}/health`,
      IMAGE: 'registry.example.com/app:new',
      SLACK_WEBHOOK_URL: `${base}/slack`,
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('dry run: docker service rollback --detach=false stack_app')
    expect(slack).toEqual([expect.stringContaining('Rolled back stack_app from registry.example.com/app:new')])
    expect(slack[0]).toContain('40 errors logged')
  })

  it('one bad poll is not enough to roll back', async () => {
    const { base } = await fake([{ status: 200 }, { status: 503 }, { status: 200 }])
    const r = await guard({ HEALTH_URL: `${base}/health` })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('unhealthy (1/2)')
  })

  it('rolls back when the new revision never answers', async () => {
    const { base } = await fake([{ status: 200, revision: 'old' }])
    const r = await guard({ HEALTH_URL: `${base}/health`, EXPECT_REVISION: 'new', START_TIMEOUT_S: '1' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('did not answer within 1s')
  })

  it('refuses to run without SERVICE and HEALTH_URL', async () => {
    const r = await guard({ SERVICE: '' })
    expect(r.code).toBe(2)
  })
})
