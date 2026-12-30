import { type Clock, errorMessage, type EventBus, type Hooks, type Logger, sleep } from '@mp/core'
import type { Directory } from '@mp/directory'
import type { Events, IngestInput } from '@mp/events'
import type { FilesService } from '@mp/files'
import type { SlackSurfaces } from '@mp/integration-slack'
import type { IntegrationEvent, WebhookRequest } from '@mp/mcp'
import type { Records } from '@mp/records'
import type { SecretStore } from '@mp/secrets'
import type { Sessions } from '@mp/sessions'
import type { ToolHandler, ToolRegistry } from '@mp/tools'
import { rememberPost } from '../feedback/index.ts'
import { type AvatarSync, createAvatarSync } from './avatars.ts'
import { createIdentityResolver, defineIdentityKinds, type IdentityResolver } from './identity.ts'
import type { IdentityLookup } from './identity-lookups.ts'
import { createInstance, InstanceCache, type IntegrationInstance } from './instances.ts'
import { defineInteractionKind, interactionStore, noteAnswerEvent, registerAskPolicy } from './interactions.ts'
import { registerPersonalLinkPolicy } from './personal-links.ts'
import { registerIntegrationPolicies } from './policies.ts'
import type { ProvisioningOptions } from './provisioning.ts'
import { githubCommentWithFilesHandler, gitlabCommentWithFilesHandler, gitlabUploadFileHandler } from './git-host-files.ts'
import { slackGetFileHandler, slackUploadFileHandler } from './slack-files.ts'
import { createSlackMembership, type SlackMembership } from './slack-members.ts'
import { INTEGRATION_SPECS, integrationEffect, type IntegrationSpec } from './specs.ts'
import { whatsappGetFileHandler, whatsappReadMessagesHandler, whatsappUploadFileHandler } from './whatsapp-tools.ts'
import { telegramGetFileHandler, telegramReadMessagesHandler, telegramUploadFileHandler } from './telegram-tools.ts'

export { closingReason, mergeRequestSubject, needsExternalReply, pullRequestSubject } from './policies.ts'
export { INTEGRATION_SPECS, type IntegrationSpec } from './specs.ts'
export { identityRoutes } from './identity-routes.ts'
export type { IdentityLookup } from './identity-lookups.ts'
export type { IdentityResolver, ResolvedUser } from './identity.ts'
export { ADMIN_AVATAR_SOURCE, type AvatarSync, defineAvatarFields } from './avatars.ts'
export type { IntegrationInstance } from './instances.ts'
export { mayOpenAsSlackChannelMember, type SlackMembership, SLACK_MEMBERS_TTL_MS } from './slack-members.ts'
export { hasPersonalLink, isOneToOne, PERSONAL_LINK_MARKERS } from './personal-links.ts'
export {
  createGithubHookProvisioning,
  createHookProvisioning,
  createRepoHookProvisioning,
  GITHUB_HOOK_KIND,
  GITHUB_HOOKS_TOKEN_SECRET,
  githubHookProvisioning,
  GITLAB_HOOK_KIND,
  gitlabHookProvisioning,
  type HookProvisioning,
  type ProvisioningOptions,
} from './provisioning.ts'
export { INTERACTION_KIND, type InteractionData } from './interactions.ts'
export { integrationStatusRoutes, integrationsStatus, type IntegrationsStatus } from './status.ts'

/** How long a webhook response waits for its events to be ingested before answering anyway. */
export const WEBHOOK_BUDGET_MS: Record<string, number> = { slack: 2000 }
const DEFAULT_WEBHOOK_BUDGET_MS = 5000
/** Attempts per event ingest (the ingest is idempotent by dedupe key). */
const INGEST_ATTEMPTS = 4

/** Options for the integrations, mostly for tests. */
export interface IntegrationsOptions {
  /** Integrations to enable. Default: all first-party ones (`slack`, `linear`, `gitlab`, `github`, `telegram`). */
  enabled?: string[]
  /** Replaces `fetch` for every integration API call. */
  fetch?: typeof fetch
  /** API base URL per integration (tests, self-hosted GitLab). */
  baseUrls?: Record<string, string>
  /** How long resolved secrets are reused. Default 60 s; a change to a `secret` record drops them at once. */
  secretsTtlMs?: number
  /** GitLab webhook provisioning timing (src/integrations/provisioning.ts). */
  provisioning?: ProvisioningOptions
  /** How long an event waits for its users to be looked up (./identity.ts). Default 1.5 s. */
  identityTimeoutMs?: number
  /** Replaces an integration's user lookup (./identity-lookups.ts), by integration name. */
  identityLookups?: Record<string, IdentityLookup>
}

export interface IntegrationsDeps {
  /**
   * Whether an enabled integration is on right now (feature flags, src/features.ts). While off, its webhooks
   * answer 404, its tools are hidden from employees and refuse calls. Default: always on.
   */
  isEnabled?: (name: string) => Promise<boolean>
  tools: ToolRegistry
  hooks: Hooks
  bus: EventBus
  secrets: SecretStore
  /** Ingesting enqueues the event for routing. */
  events: Events
  sessions: Sessions
  directory: Directory
  /** Holds `identity_link` records: integration users and the contacts they are. */
  records: Records
  /**
   * Employees' files: Slack's get_file saves into them and upload_file reads from them. Without it, get_file only
   * reads a file's metadata and upload_file refuses.
   */
  files?: FilesService
  /** The harness's public address (`PUBLIC_URL`): GitHub's comment_with_files links files on its Files page. */
  publicUrl?: string
  /** The Home tab's and unfurls' content of an employee's Slack app (src/integrations/slack-home.ts). */
  slackSurfaces?: (employeeId: string | undefined) => SlackSurfaces | undefined
  /** After a Slack event of a person is stored: the welcome on their first message (src/integrations/slack-home.ts). */
  onSlackEvent?: (input: {
    employeeId: string
    type: string
    slackUserId?: string
    contactId?: string
    /** When the event was stored. */
    at?: string
  }) => Promise<void>
  clock: Clock
  logger: Logger
}

/** What a webhook request gets back. */
export interface WebhookResponse {
  status: number
  body: string
  headers: Record<string, string>
}

export interface Integrations {
  /** The enabled integration specs, by name. */
  readonly specs: Record<string, IntegrationSpec>
  /** Registered tool names (`mcp.<integration>.<tool>`). */
  readonly toolNames: string[]
  /** The instance an employee's calls go through (the deployment-wide one without an employee). */
  instanceFor(name: string, employeeId?: string): Promise<IntegrationInstance>
  /**
   * Tool patterns an employee isn't offered: `mcp.<integration>.*` for each integration it has no
   * token for, so the model doesn't try tools that can only fail. Setting the token brings them back.
   */
  hiddenToolsFor(employeeId: string): Promise<string[]>
  /**
   * Handles one webhook: `employeeRef` (an employee id or handle) selects that
   * employee's secrets, and its events carry the employee id. Events are
   * ingested with their actor mapped to a contact.
   */
  handleWebhook(name: string, employeeRef: string | undefined, req: WebhookRequest): Promise<WebhookResponse>
  /** Integration users to contacts: actors and mentions of incoming events (./identity.ts). */
  readonly identity: IdentityResolver
  /** Contacts' profile pictures from the integrations' directories (Slack): backfill and refresh (./avatars.ts). */
  readonly avatars: AvatarSync
  /** Slack channel membership, for the `slack_channel` audience (./slack-members.ts); null without Slack. */
  readonly slackMembership: SlackMembership | null
  /** Resolves when every webhook ingest in progress has finished (tests, shutdown). */
  idle(): Promise<void>
  close(): Promise<void>
}

const jsonResponse = (status: number, value: unknown): WebhookResponse => ({
  status,
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' },
})

/**
 * The first-party integrations (Slack, Linear, GitLab, GitHub, Telegram), per employee
 * (docs/spec.md#integrations):
 *
 * - **Instances** per employee and secret version, from the employee's
 *   secrets with the deployment-wide ones as fallback (`InstanceCache`).
 * - **Tools** `mcp.<integration>.<tool>`, registered once. Each call goes to
 *   the calling employee's instance, over its own in-process MCP client.
 * - **Webhooks** in, verified by the integration, turned into events with the
 *   actor mapped to a contact.
 * - **Policies**: subscription hygiene, the 👀 and chat replies going back out
 *   (Slack, Telegram), and MR subscriptions after `create_merge_request`.
 */
export async function createIntegrations(deps: IntegrationsDeps, opts: IntegrationsOptions = {}): Promise<Integrations> {
  const logger = deps.logger.child({ component: 'integrations' })
  const enabled = opts.enabled ?? Object.keys(INTEGRATION_SPECS)
  const specs: Record<string, IntegrationSpec> = {}
  for (const name of enabled) {
    const spec = INTEGRATION_SPECS[name]
    if (spec) specs[name] = spec
    else logger.warn('unknown integration, ignored', { integration: name })
  }
  defineInteractionKind(deps.records)
  const isOn = (name: string) => deps.isEnabled?.(name) ?? Promise.resolve(true)
  const factoryDeps = (spec: IntegrationSpec) => ({
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.baseUrls?.[spec.name] ? { baseUrl: opts.baseUrls[spec.name] } : {}),
    slackInteractions: (employeeId: string | undefined) => interactionStore(deps.records, employeeId),
    ...(deps.slackSurfaces ? { slackSurfaces: deps.slackSurfaces } : {}),
  })
  const cache = new InstanceCache({
    secrets: deps.secrets,
    clock: deps.clock,
    logger,
    factoryDeps,
    ...(opts.secretsTtlMs !== undefined ? { secretsTtlMs: opts.secretsTtlMs } : {}),
  })
  const offSecrets = deps.bus.subscribe<{ kind: string }>('record.changed', (m) => {
    if (m.payload.kind === 'secret') cache.invalidate()
  })
  defineIdentityKinds(deps.records)
  const identity = createIdentityResolver(
    { records: deps.records, directory: deps.directory, clock: deps.clock, logger: logger.child({ component: 'identity' }) },
    opts.identityTimeoutMs !== undefined ? { timeoutMs: opts.identityTimeoutMs } : {},
  )
  const lookupOf = (spec: IntegrationSpec) => opts.identityLookups?.[spec.name] ?? spec.identity
  const instanceFor = (spec: IntegrationSpec, employeeId: string | undefined) => cache.get(spec, employeeId)
  const avatars = createAvatarSync({
    directory: deps.directory,
    clock: deps.clock,
    logger: logger.child({ component: 'avatars' }),
    specs,
    lookupOf,
    instanceFor,
  })

  // ── Tools: definitions from an instance with placeholder secrets, calls to the caller's instance ──
  const toolNames: string[] = []
  /**
   * Tools the server does itself instead of the MCP server: Slack's and Telegram's get_file write into the
   * employee's files, and upload_file reads from them; Telegram's read_messages reads the stored events.
   */
  const serverHandlers: Record<string, ToolHandler> = {}
  if (specs.slack && deps.files) {
    const slackFileDeps = {
      instanceFor: (employeeId: string) => instanceFor(specs.slack!, employeeId),
      files: deps.files,
      logger,
    }
    serverHandlers[`mcp.${specs.slack.name}.get_file`] = slackGetFileHandler(slackFileDeps)
    serverHandlers[`mcp.${specs.slack.name}.upload_file`] = slackUploadFileHandler(slackFileDeps)
  }
  // Files on merge requests (src/integrations/git-host-files.ts): GitLab uploads them, GitHub links them.
  if (specs.gitlab && deps.files) {
    const gl = { instanceFor: (employeeId: string) => instanceFor(specs.gitlab!, employeeId), files: deps.files, logger }
    serverHandlers[`mcp.${specs.gitlab.name}.upload_file`] = gitlabUploadFileHandler(gl)
    serverHandlers[`mcp.${specs.gitlab.name}.comment_with_files`] = gitlabCommentWithFilesHandler(gl)
  }
  if (specs.github && deps.files) {
    serverHandlers[`mcp.${specs.github.name}.comment_with_files`] = githubCommentWithFilesHandler({
      instanceFor: (employeeId: string) => instanceFor(specs.github!, employeeId),
      files: deps.files,
      logger,
      ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}),
    })
  }
  if (specs.telegram) {
    // Telegram's read_messages reads the stored events (bots have no chat history); its files go through the employee's files.
    const tg = { instanceFor: (employeeId: string) => instanceFor(specs.telegram!, employeeId), logger }
    serverHandlers[`mcp.${specs.telegram.name}.read_messages`] = telegramReadMessagesHandler({
      ...tg,
      events: deps.events,
      now: () => deps.clock.now(),
    })
    if (deps.files) {
      serverHandlers[`mcp.${specs.telegram.name}.get_file`] = telegramGetFileHandler({ ...tg, files: deps.files })
      serverHandlers[`mcp.${specs.telegram.name}.upload_file`] = telegramUploadFileHandler({ ...tg, files: deps.files })
    }
  }
  if (specs.whatsapp) {
    const wa = { instanceFor: (employeeId: string) => instanceFor(specs.whatsapp!, employeeId), logger }
    serverHandlers['mcp.whatsapp.read_messages'] = whatsappReadMessagesHandler({
      ...wa,
      events: deps.events,
      now: () => deps.clock.now(),
    })
    if (deps.files) {
      serverHandlers['mcp.whatsapp.get_file'] = whatsappGetFileHandler({ ...wa, files: deps.files })
      serverHandlers['mcp.whatsapp.upload_file'] = whatsappUploadFileHandler({ ...wa, files: deps.files })
    }
  }
  /** An integration that is off (feature flag) refuses its tools' calls. */
  const gateTool =
    (spec: IntegrationSpec, handler: ToolHandler): ToolHandler =>
    async (args, ctx) =>
      (await isOn(spec.name))
        ? handler(args, ctx)
        : { output: { error: `${spec.label} is turned off (Settings → Features)` }, isError: true }
  for (const spec of Object.values(specs)) {
    const definitions = createInstance(spec, undefined, {}, { clock: deps.clock, logger, ...factoryDeps(spec) })
    try {
      for (const t of await definitions.listTools()) {
        const name = `mcp.${spec.name}.${t.name}`
        deps.tools.register(
          {
            name,
            description: t.description,
            parameters: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
            effect: integrationEffect(spec, t),
            source: 'mcp',
            server: spec.name,
            // Declared so the runner redacts the values from outputs and records their use.
            secrets: [spec.tokenSecret],
          },
          gateTool(
            spec,
            serverHandlers[name] ??
              (async (args, ctx) => {
                const instance = await instanceFor(spec, ctx.employeeId)
                if (!instance.hasToken)
                  return {
                    output: { error: `${spec.label} isn't set up for this employee: set the ${spec.tokenSecret} secret` },
                    isError: true,
                  }
                const r = await instance.callTool(t.name, (args ?? {}) as Record<string, unknown>, ctx.signal, ctx.timeoutMs)
                return r.isError ? { output: r.output, isError: true } : { output: r.output }
              }),
          ),
          { replace: true },
        )
        toolNames.push(name)
      }
    } finally {
      await definitions.close()
    }
  }
  toolNames.sort()

  // Read from the secret store each time (not the instance cache), so a token set a moment ago counts.
  const hiddenToolsFor = async (employeeId: string): Promise<string[]> => {
    const all = Object.values(specs)
    const values = await deps.secrets.resolve(
      all.map((spec) => spec.tokenSecret),
      { employeeId },
    )
    const hidden: string[] = []
    for (const spec of all) if (!values[spec.tokenSecret] || !(await isOn(spec.name))) hidden.push(`mcp.${spec.name}.*`)
    return hidden
  }

  const offPolicies = registerIntegrationPolicies({
    hooks: deps.hooks,
    bus: deps.bus,
    events: deps.events,
    sessions: deps.sessions,
    clock: deps.clock,
    logger,
    specs,
    instanceFor: (spec, employeeId) => instanceFor(spec, employeeId),
    acknowledges: async (employeeId) =>
      (await deps.records.get<{ ackReaction?: boolean }>('employee', employeeId))?.data.ackReaction !== false,
    // Reactions on it are feedback later (src/feedback): they need the session, run and thread that wrote it.
    onPosted: (post) => rememberPost(deps.records, deps.clock, post),
  })

  // Personal links stay in 1:1 conversations (./personal-links.ts).
  const offPersonalLinks = specs.slack ? registerPersonalLinkPolicy(deps.hooks, specs.slack.name) : () => {}
  const slackMembership = specs.slack
    ? createSlackMembership({
        directory: deps.directory,
        instanceFor: (employeeId) => instanceFor(specs.slack!, employeeId),
        clock: deps.clock,
        logger: logger.child({ component: 'slack-members' }),
      })
    : null

  const offAsk = specs.slack
    ? registerAskPolicy({
        hooks: deps.hooks,
        records: deps.records,
        events: deps.events,
        logger,
        toolName: `mcp.${specs.slack.name}.ask`,
      })
    : () => {}

  // ── Webhooks ──────────────────────────────────────────────────────────────
  const pending = new Set<Promise<void>>()

  const resolveEmployee = async (ref: string) =>
    (await deps.directory.employees.get(ref)) ?? (await deps.directory.employees.byHandle(ref))

  const ingestOne = async (instance: IntegrationInstance, e: IntegrationEvent, employeeId: string | undefined) => {
    // Who it is, before routing: the router's priority, the requester and `payload.author` filters depend on it.
    // A contact is made of a stranger (anyone who has the number) only for an employee that takes their messages.
    const employee = employeeId ? await deps.directory.employees.get(employeeId) : null
    const who = await identity.annotate(instance.integration, lookupOf(instance.spec), e, {
      strangers: employee?.data.outsiderDms === true,
    })
    const input: IngestInput = {
      source: e.source,
      type: e.type,
      // Per employee: two employees' apps in one workspace each get their own delivery of the same
      // message (a mention of one is a plain reply to the other), and each must reach its employee.
      dedupeKey: employeeId ? `${e.dedupeKey}@${employeeId}` : e.dedupeKey,
      ...(e.subject ? { subject: e.subject } : {}),
      ...(who.text ? { text: who.text } : {}),
      payload: who.payload,
      ...(employeeId ? { employeeId } : {}),
      ...(who.contactId ? { actorContactId: who.contactId } : {}),
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const { event, created } = await deps.events.ingest(input)
        logger.debug('webhook event ingested', { integration: instance.spec.name, type: e.type, eventId: event.id, created })
        if (created && e.type === 'interaction.answered')
          await noteAnswerEvent(deps.records, e.payload, event.id, who.contactId, logger)
        // The welcome goes out beside the routing, never in its way.
        if (created && employeeId && instance.spec.name === 'slack' && deps.onSlackEvent) {
          const hook = deps
            .onSlackEvent({
              employeeId,
              type: e.type,
              ...(e.actor?.system === 'slack' ? { slackUserId: e.actor.id } : {}),
              ...(who.contactId ? { contactId: who.contactId } : {}),
              at: event.createdAt,
            })
            .catch((err) => logger.warn('slack event follow-up failed', { err: errorMessage(err) }))
          pending.add(hook)
          void hook.finally(() => pending.delete(hook))
        }
        return
      } catch (err) {
        if (attempt >= INGEST_ATTEMPTS) throw err
        await sleep(100 * 2 ** attempt)
      }
    }
  }

  const handleWebhook: Integrations['handleWebhook'] = async (name, employeeRef, req) => {
    const spec = specs[name]
    if (!spec) return jsonResponse(404, { error: `no integration ${name}` })
    if (!(await isOn(name))) return jsonResponse(404, { error: `${spec.label} is turned off (Settings → Features)` })
    let employeeId: string | undefined
    if (employeeRef !== undefined) {
      const employee = await resolveEmployee(employeeRef)
      if (!employee) return jsonResponse(404, { error: `no employee ${employeeRef}` })
      employeeId = employee.id
    }
    const instance = await instanceFor(spec, employeeId)
    if (!instance.hasWebhookSecret)
      return jsonResponse(404, {
        error: `${spec.label} webhooks aren't set up ${employeeId ? 'for this employee' : 'for the deployment'}: set the ${spec.webhookSecret} secret`,
      })
    const result = await instance.integration.handleWebhook(req)
    const response: WebhookResponse = {
      status: result.status,
      body: result.body ?? '',
      headers: result.headers ?? {},
    }
    if (result.status >= 300) return response
    // Work the integration does after answering (Slack's interactivity wants a 200 within 3 s).
    const after = result.after
    if (after) {
      const later = (async () => {
        for (const e of await after()) await ingestOne(instance, e, employeeId)
      })().catch((err) => logger.error('webhook follow-up failed', { integration: name, employeeId, err: errorMessage(err) }))
      pending.add(later)
      void later.finally(() => pending.delete(later))
    }
    if (!result.events.length) return response

    // Ingest after verifying. Answer once it's done, or when the budget runs out (Slack wants an
    // answer within 3 s), in which case the ingest finishes in the background.
    const work = (async () => {
      for (const e of result.events) await ingestOne(instance, e, employeeId)
    })()
    const tracked = work.catch((err) =>
      logger.error('webhook events could not be ingested', { integration: name, employeeId, err: errorMessage(err) }),
    )
    pending.add(tracked)
    void tracked.finally(() => pending.delete(tracked))
    const budget = WEBHOOK_BUDGET_MS[name] ?? DEFAULT_WEBHOOK_BUDGET_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      work.then(
        () => 'done' as const,
        () => 'failed' as const,
      ),
      new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), budget)
      }),
    ])
    clearTimeout(timer)
    // The sender retries a failed delivery, and the dedupe keys make that safe.
    if (outcome === 'failed') return jsonResponse(500, { error: 'the events could not be stored; retry' })
    if (outcome === 'late') logger.warn('webhook answered before its events were stored', { integration: name, budget })
    return response
  }

  return {
    specs,
    toolNames,
    hiddenToolsFor,
    instanceFor: (name, employeeId) => {
      const spec = specs[name]
      if (!spec) throw new Error(`no integration ${name}`)
      return instanceFor(spec, employeeId)
    },
    handleWebhook,
    identity,
    avatars,
    slackMembership,
    async idle() {
      while (pending.size) await Promise.all([...pending])
      await identity.idle()
    },
    async close() {
      offSecrets()
      offPolicies()
      offAsk()
      offPersonalLinks()
      await Promise.all([...pending])
      await identity.idle()
      await cache.close()
    },
  }
}
