import { type Clock, isMpError, type Logger, silentLogger, ValidationError } from '@mp/core'
import type { ExternalUser, Integration } from '@mp/mcp'
import { createGithubClient, DEFAULT_BASE_URL, type GithubClient } from './client.ts'
import { createGithubMcpServer, SERVER_NAME } from './tools.ts'
import { handleGithubWebhook, SYSTEM } from './webhook.ts'

export interface GithubIntegrationOptions {
  /** Plain values, resolved by the server from its secrets. */
  secrets: {
    /** A machine user's personal access token (fine-grained or classic `repo`). */
    token: string
    /** The webhook's secret: deliveries are signed with it (`X-Hub-Signature-256`). */
    webhookSecret: string
  }
  /** Default `https://github.com`; GitHub Enterprise Server works the same (the API is at `<baseUrl>/api/v3`). */
  baseUrl?: string
  fetch?: typeof fetch
  clock?: Clock
  logger?: Logger
  /** Client tuning, mostly for tests. */
  retry?: { maxRetries?: number; retryBaseMs?: number; retryMaxMs?: number; timeoutMs?: number }
}

export interface GithubIntegration extends Integration {
  /** The REST and GraphQL client the tools use (it refuses anything that merges). */
  readonly client: GithubClient
}

/** The GitHub integration: MCP tools (never merging), webhooks in, and identity lookup. */
export function createGithubIntegration(opts: GithubIntegrationOptions): GithubIntegration {
  if (!opts.secrets?.token) throw new ValidationError('the GitHub integration needs a token')
  if (!opts.secrets.webhookSecret) throw new ValidationError('the GitHub integration needs a webhook secret')
  const logger = (opts.logger ?? silentLogger).child({ integration: SERVER_NAME })
  const client = createGithubClient({
    baseUrl: opts.baseUrl ?? DEFAULT_BASE_URL,
    token: opts.secrets.token,
    logger,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...opts.retry,
  })
  const webhookSecret = opts.secrets.webhookSecret

  return {
    name: SERVER_NAME,
    client,
    createMcpServer: () => createGithubMcpServer(client),
    async handleWebhook(req) {
      const result = handleGithubWebhook(req, webhookSecret)
      if (result.status === 401) logger.warn('github webhook rejected: bad signature')
      else if (result.status >= 400) logger.warn('github webhook rejected', { status: result.status })
      else logger.debug('github webhook', { events: result.events.map((e) => e.type) })
      return result
    },
    async resolveUser(externalId: string): Promise<ExternalUser | null> {
      const ref = externalId.trim().replace(/^@/, '')
      if (!ref) return null
      let u: any
      try {
        // A numeric id is looked up by id; anything else is a login.
        u = await client.get(/^\d+$/.test(ref) ? `/user/${ref}` : `/users/${encodeURIComponent(ref)}`)
      } catch (e) {
        if (isMpError(e, 'integration_request') && e.details?.status === 404) return null
        throw e
      }
      if (!u?.login) return null
      const login = String(u.login)
      const name = u.name ? String(u.name) : undefined
      const bot = u.type === 'Bot' || /\[bot\]$/.test(login) || login === 'ghost'
      return {
        handle: { system: SYSTEM, id: login },
        ...(u.email ? { email: String(u.email) } : {}),
        ...(name ? { name } : {}),
        ...(name && name !== login ? { displayName: login } : {}),
        ...(bot ? { bot: true } : {}),
      }
    },
  }
}
