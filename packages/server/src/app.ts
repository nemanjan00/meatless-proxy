import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { serve, type ServerType } from '@hono/node-server'
import { createNodeWebSocket } from '@hono/node-ws'
import { errorMessage } from '@mp/core'
import { pendingMigrations } from '@mp/store-postgres'
import { Hono } from 'hono'
import { bootstrap, isEmpty, migrateEmployees } from './bootstrap.ts'
import { addStdlibToolsToRouters } from './router-tools.ts'
import type { Config } from './config.ts'
import { createAuth, ensureAdmin, principalOf } from './auth/index.ts'
import { oauthRoutes } from './oauth/index.ts'
import { apiRoutes } from './http/api.ts'
import { chatAttachmentRoutes } from './http/chat-attachments.ts'
import { Metrics, metricsRoutes } from './http/metrics.ts'
import { defaultWebDist, serveWeb } from './http/static.ts'
import { webhookRoutes } from './http/webhooks.ts'
import { customWebhookRoutes } from './http/custom-webhooks.ts'
import { databaseRoutes } from './http/databases.ts'
import { mcpServerRoutes } from './http/mcp-servers.ts'
import { limitRoutes } from './http/limits.ts'
import { setupChecklistRoutes } from './setup-checklist.ts'
import { usageActivityRoutes } from './http/usage-activity.ts'
import { responseTimesRoutes } from './http/response-times.ts'
import { feedbackRoutes } from './feedback/routes.ts'
import { triggerFlowRoutes } from './http/trigger-flow.ts'
import { eventExploreRoutes } from './http/event-explore.ts'
import { modelRoutes } from './http/models.ts'
import { featureRoutes, requireFeature } from './http/features.ts'
import { sendError } from './http/util.ts'
import { LiveHub, NowTracker } from './live.ts'
import { ChatActivity, chatActivityRoutes } from './chat-activity.ts'
import { notificationPrefsRoutes } from './notification-prefs.ts'
import { PushService } from './push/index.ts'
import { pushRoutes } from './push/routes.ts'
import { HarnessMcpServer } from './mcp-server.ts'
import { AdminMcpServer } from './admin-mcp.ts'
import { type Assistant, registerAssistant } from './assistant/index.ts'
import {
  githubHookProvisioning,
  gitlabHookProvisioning,
  type HookProvisioning,
  identityRoutes,
  integrationStatusRoutes,
} from './integrations/index.ts'
import { createPreviews, type Previews } from './previews/index.ts'
import { AppKeeper, createAppServing, type AppServing } from './apps/index.ts'
import { createArtifactServing, type ArtifactServing } from './artifacts/index.ts'
import { createThumbnailService, type ThumbnailService } from './thumbnails/index.ts'
import { seedBuiltinSkills } from './builtin-skills.ts'
import {
  EnvironmentKeeper,
  EnvironmentMonitor,
  EnvironmentViews,
  IdleEnvironmentStopper,
  TerminalSessions,
  environmentRoutes,
} from './environments/index.ts'
import { procedureRoutes } from './procedures/index.ts'
import { Proposals, proposalRoutes } from './proposals/index.ts'
import { Housekeeping, housekeepingRoutes } from './housekeeping/index.ts'
import { Views } from './http/views.ts'
import { backfillTaskNames, scheduleRoutes, trackScheduledRuns } from './schedules/index.ts'
import { knowledgeRoutes, registerKnowledgeUse } from './knowledge/index.ts'
import { registerCapturedSecretMasking } from './captured-secrets.ts'
import { projectRoutes } from './projects/index.ts'
import { localProjectRoutes } from './local-projects/index.ts'
import { registerSessionMemory } from './session-memory.ts'
import { registerThreadContext } from './thread-context.ts'
import { backfillPrivateWork, upgradeEmployees, watchEmployeePrompts } from './upgrade.ts'
import { registerSessionProjects } from './session-projects.ts'
import { registerSessionRequester } from './session-requester.ts'
import { registerSessionChannelSkills } from './session-channel-skills.ts'
import { createSetup, type Setup, setupRoutes } from './setup/index.ts'
import { ensureSshKey } from './ssh.ts'
import { buildServices, type AppOverrides, type Services } from './services.ts'
import { recoverQueues, startWorkers, type Workers } from './workers.ts'

export const VERSION = '0.0.0'

export interface StartOptions {
  /** Listen for HTTP (default true). Without it only the workers run, e.g. for `app.request()` tests. */
  http?: boolean
  /** Override the configured port (0 picks a free one). */
  port?: number
  /** Start queue workers (default true). */
  workers?: boolean
  /**
   * Override the preview listener's port (0 picks a free one), or `false` for no listener. It listens when previews are
   * enabled, or for artifacts when the port allows.
   */
  previewPort?: number | false
}

export interface App {
  /** The hono app: HTTP API, `/ws`, `/mcp` and the web UI. */
  app: Hono
  services: Services
  live: LiveHub
  /** Web Push to people's devices (src/push). */
  push: PushService
  /** Who is working on each chat thread (src/chat-activity.ts). */
  activity: ChatActivity
  mcp: HarnessMcpServer
  /** The admin UI over MCP, at `/mcp/admin` (src/admin-mcp.ts). */
  adminMcp: AdminMcpServer
  /** The dashboard assistant: its conversations, docs and the proposals seam (src/assistant). */
  assistant: Assistant
  /** Live previews: tokens, the preview listener, and the harness's refusal of preview origins. */
  previews: Previews
  /** Artifacts (src/artifacts): the API, and their pages on the preview listener's origin. */
  artifacts: ArtifactServing
  /** Apps (src/apps): the API, and the apps themselves at `<name>.<APPS_DOMAIN>` on the preview listener. */
  apps: AppServing
  /** Puts idle apps to sleep and starts always-on ones, where the workers run. */
  appKeeper: AppKeeper
  /** Pictures of artifacts' and apps' pages for the galleries (src/thumbnails). */
  thumbnails: ThumbnailService
  /** What runs in each environment, and its metrics while someone watches (src/environments). */
  environments: EnvironmentMonitor
  /** Stops environments nobody used for ENV_IDLE_STOP_MINUTES (src/environments). It starts with the workers. */
  idleStopper: IdleEnvironmentStopper
  /** Starts kept-alive environments again and their start commands (src/environments/keeper.ts). It starts with the workers. */
  keeper: EnvironmentKeeper
  /** Web terminals into environments (src/environments/terminal.ts). */
  terminals: TerminalSessions
  /** GitLab webhook self-provisioning (src/integrations/provisioning.ts), null when GitLab is disabled. It starts with the workers. */
  hookProvisioning: HookProvisioning | null
  /** GitHub's webhook self-provisioning, the same over the GitHub API; null when GitHub is disabled. */
  githubHookProvisioning: HookProvisioning | null
  /** Guided integration setup (src/setup): cached checks and webhook activity. */
  setup: Setup
  /** Starts workers, rebuilds the queues from the database, and listens. Resolves with the bound ports. */
  start(opts?: StartOptions): Promise<{ port: number | null; previewPort?: number | null }>
  /** Graceful shutdown: stop taking jobs, let running jobs reach a boundary, close queue, MCP and store. */
  stop(opts?: { timeoutMs?: number }): Promise<void>
}

/** The composition root: wires every adapter and service and builds the HTTP app. */
export async function createApp(config: Config, overrides: AppOverrides = {}): Promise<App> {
  const services = await buildServices(config, overrides)
  const log = services.logger
  registerSessionMemory(services)
  registerThreadContext(services)
  registerSessionProjects(services)
  registerSessionRequester(services)
  registerSessionChannelSkills(services)
  registerKnowledgeUse(services)
  // Pasted keys never come back in a tool result (src/captured-secrets.ts).
  registerCapturedSecretMasking(services)
  // Each scheduled task's last run follows its runs (src/schedules).
  trackScheduledRuns(services)
  if (config.MP_BOOTSTRAP && (await isEmpty(services))) {
    const r = await bootstrap(services)
    log.info('bootstrap done', { employeeId: r.employeeId, routerSessionId: r.routerSessionId })
  }
  // An admin to sign in as, and a one-time link to do it while no admin has signed in yet.
  if (config.MP_BOOTSTRAP) await ensureAdmin(services)
  // Employees created before keypairs existed (or while a key write failed) get one now.
  for (const e of (await services.directory.employees.list()).items) await ensureSshKey(services, e.id)
  // Employees from older versions: the old default personality, projects in `scope` instead of links.
  await migrateEmployees(services)
  // The harness's own company skills (e.g. Building mini apps): created once, updated only while unedited.
  if (config.MP_BUILTIN_SKILLS) await seedBuiltinSkills(services)
  // Then provisioning they may have missed (router instructions, routing toolset, trigger shape), and a router
  // context rebuilt with the current employee prompt when it changed.
  await upgradeEmployees(services)
  // Work from DMs handled before sessions were marked private gets its mark once.
  await backfillPrivateWork(services)
  // Scheduled tasks from before names existed get one, in the background: naming may take a model call each.
  void backfillTaskNames(services).catch((err) => log.warn('could not name scheduled tasks', { err: errorMessage(err) }))
  // An edited employee (personality, instructions, name, role) gets a router context with its current prompt.
  watchEmployeePrompts(services)
  // Router contexts created before a stdlib tool existed (time.now, code.run) get it now.
  await addStdlibToolsToRouters(services)
  const hookProvisioning = gitlabHookProvisioning(services, overrides.integrations)
  const githubProvisioning = githubHookProvisioning(services, overrides.integrations)
  // Guided integration setup and new employees (src/setup): the employee page.
  const setup = createSetup(services, {
    integrations: overrides.integrations,
    provisioning: () => hookProvisioning,
    githubProvisioning: () => githubProvisioning,
  })

  const tracker = new NowTracker(services)
  // Who is working on each chat thread (src/chat-activity.ts), before the live hub that forwards it.
  const activity = new ChatActivity(services)
  const live = new LiveHub(services)
  // Web Push: inbox items to the devices people turned it on for, with every tab closed (src/push).
  const push = new PushService(services, overrides.push)
  const stopPush = push.start()
  const mcp = new HarnessMcpServer(services)
  let boundPort: number | null = null
  const previews = createPreviews(services, { harnessPort: () => boundPort })
  // Artifacts are served by the preview listener, on its origin, never the harness's (src/artifacts).
  const artifacts = createArtifactServing(services, previews)
  // Apps are served by the preview listener too, each on its own origin <name>.<APPS_DOMAIN> (src/apps).
  const appServing = createAppServing(services, previews)
  const appKeeper = new AppKeeper(services)
  // Pictures of artifacts' and apps' pages, in a headless browser with no network (src/thumbnails).
  const thumbnails = createThumbnailService(
    services,
    { artifacts, previews },
    {
      ...(overrides.screenshotter !== undefined ? { screenshotter: overrides.screenshotter } : {}),
      ...(overrides.thumbnailDebounceMs !== undefined ? { debounceMs: overrides.thumbnailDebounceMs } : {}),
    },
  )
  // The Environments page: what runs where, metrics while someone watches (src/environments).
  const environments = new EnvironmentMonitor(services, live)

  const app = new Hono()
  app.onError((err, c) => sendError(c, err, log))
  app.notFound((c) => c.json({ error: { code: 'not_found', message: `no route ${c.req.method} ${c.req.path}` } }, 404))
  // Metrics count every request; then security headers and the sign-in guard (src/auth/guard.ts).
  const metrics = new Metrics(services)
  const auth = createAuth(services, overrides.auth)
  // Nothing of the harness answers on, or to, a preview origin (src/previews).
  app.use('*', metrics.middleware(), previews.refuse, appServing.refuse, ...auth.middleware)

  const ws = createNodeWebSocket({ app })
  app.get(
    '/ws',
    ws.upgradeWebSocket((c) => {
      const p = principalOf(c)
      const viewer = { contactId: p.contactId, admin: p.access === 'admin' }
      let conn: ReturnType<LiveHub['connect']> | null = null
      return {
        onOpen: (_evt, socket) => {
          conn = live.connect(socket, viewer)
        },
        onMessage: (evt) => conn?.message(typeof evt.data === 'string' ? evt.data : String(evt.data)),
        onClose: () => conn?.close(),
        onError: () => conn?.close(),
      }
    }),
  )
  app.all('/mcp', (c) => mcp.handle(c.req.raw))
  // The admin UI over MCP: its tools call this app with the caller's token (src/admin-mcp.ts).
  const adminMcp = new AdminMcpServer(
    services,
    (req) => app.fetch(req),
    () => app.routes,
  )
  app.all('/mcp/admin', (c) => adminMcp.handle(c.req.raw))
  // The dashboard assistant (src/assistant): a sidebar chat whose tools call this app as the signed-in person.
  const assistant = registerAssistant(services, {
    fetch: (req) => app.fetch(req),
    routes: () => app.routes,
    ...(config.DOCS_ROOT ? { docsRoot: config.DOCS_ROOT } : {}),
  })

  const migrationsReady = async () => {
    if (!services.pool) return true
    return (await pendingMigrations({ pool: services.pool, schema: config.DATABASE_SCHEMA ?? 'public' })).length === 0
  }
  app.route('/', setupRoutes(services, setup)) // before the webhooks: it records their activity
  // Before the integrations' /webhooks/:integration/:employee, which would take /webhooks/custom/<id>.
  app.route('/', customWebhookRoutes(services))
  app.route('/', webhookRoutes(services))
  app.route('/', auth.routes)
  // Apps that sign in with OAuth for /mcp and /mcp/admin: vegan is their authorization server (src/oauth).
  app.route('/', oauthRoutes(services, overrides.oauth))
  app.route('/', metricsRoutes(services, metrics))
  app.route('/', previews.routes)
  app.route('/', artifacts.routes)
  app.route('/', appServing.routes)
  // Web terminals into environments (src/environments/terminal.ts), and the keeper that starts kept-alive ones again.
  const terminals = new TerminalSessions(services, {
    who: config.ENV_TERMINAL,
    idleMs: config.ENV_TERMINAL_IDLE_MINUTES * 60_000,
    maxPerEnv: config.ENV_TERMINAL_MAX_SESSIONS,
  })
  const keeper = new EnvironmentKeeper(services)
  const environmentViews = new EnvironmentViews(services, auth.visibility, environments, terminals)
  app.route('/', environmentRoutes(services, environmentViews, { sessions: terminals, upgrade: ws.upgradeWebSocket }))
  // Environments nobody used for ENV_IDLE_STOP_MINUTES are stopped, where the workers run.
  const idleStopper = new IdleEnvironmentStopper(services, environmentViews, config.ENV_IDLE_STOP_MINUTES)
  app.route(
    '/',
    integrationStatusRoutes(
      services,
      () => hookProvisioning,
      () => githubProvisioning,
    ),
  )
  app.route('/', identityRoutes(services)) // integration users and their contacts (src/integrations/identity-routes.ts)
  app.route('/', mcpServerRoutes(services))
  app.route('/', databaseRoutes(services))
  app.route('/', projectRoutes(services))
  app.route('/', localProjectRoutes(services)) // repositories the harness hosts (src/local-projects)
  app.route('/', procedureRoutes(services))
  // Proposals an employee drafted (new employees, changes), for admins to approve (src/proposals).
  app.route(
    '/',
    proposalRoutes(new Proposals(services), () => new Views(services)),
  )
  // Dreaming and the housekeeping review, per employee (src/housekeeping).
  app.route('/', housekeepingRoutes(new Housekeeping(services)))
  app.route('/', scheduleRoutes(services, auth.visibility)) // scheduled tasks and follow-ups (src/schedules)
  app.route('/', knowledgeRoutes(services, auth.visibility)) // Memory, Skills and People (src/knowledge)
  app.route('/', notificationPrefsRoutes(services))
  app.route('/', pushRoutes(push)) // push notifications on a person's devices (src/push)
  // The dashboard assistant is behind a feature flag (src/features.ts); /api/docs (the Docs page) is not.
  app.use('/api/assistant', requireFeature(services, 'assistant'))
  app.use('/api/assistant/*', requireFeature(services, 'assistant'))
  app.route('/', assistant.routes)
  app.route('/', featureRoutes(services, { version: VERSION, migrationsReady })) // Settings → Features, /api/health/deep
  app.route('/', limitRoutes(services)) // Settings → Limits and Pricing (src/http/limits.ts)
  app.route('/', setupChecklistRoutes(services)) // the first-run checklist on Now (src/setup-checklist.ts)
  app.route('/', usageActivityRoutes(services)) // Usage → Activity (src/http/usage-activity.ts)
  app.route('/', responseTimesRoutes(services)) // Usage → Activity, response times (src/http/response-times.ts)
  app.route('/', feedbackRoutes(services)) // 👍, 👎 and notes on employees' replies (src/feedback)
  app.route('/', triggerFlowRoutes(services, auth.visibility)) // the Triggers page's counts (src/http/trigger-flow.ts)
  // The Events page's counts and threads (src/http/event-explore.ts); before /api/events/:id, which would take them.
  app.route('/', eventExploreRoutes(services, auth.visibility))
  app.route('/', modelRoutes(services)) // the provider's models, for the model pickers (src/http/models.ts)
  app.route('/', chatAttachmentRoutes(services, auth.visibility))
  app.route('/', chatActivityRoutes(activity, auth.visibility))
  app.route('/', apiRoutes({ services, tracker, version: VERSION, migrationsReady, visibility: auth.visibility }))
  const webDir = config.MP_WEB_DIST ?? defaultWebDist()
  if (serveWeb(app, webDir)) log.info('serving the web UI', { dir: webDir })

  let server: ServerType | null = null
  let workers: Workers | null = null
  let stopping: Promise<void> | null = null
  let stopAvatars: (() => void) | null = null

  return {
    app,
    services,
    live,
    push,
    activity,
    mcp,
    adminMcp,
    assistant,
    previews,
    artifacts,
    apps: appServing,
    appKeeper,
    thumbnails,
    environments,
    idleStopper,
    keeper,
    terminals,
    hookProvisioning,
    githubHookProvisioning: githubProvisioning,
    setup,
    async start(opts = {}) {
      if (opts.workers !== false) {
        workers = startWorkers(services)
        const recovered = await recoverQueues(services)
        if (recovered.events || recovered.runs || recovered.timers) log.info('queues rebuilt from the database', recovered)
        hookProvisioning?.start()
        githubProvisioning?.start()
        idleStopper.start()
        keeper.start()
        appKeeper.start()
        thumbnails.start({ backfill: true })
        // Capture containers a crash left (older than any capture runs, so another instance's stays).
        void services.envCapturer
          ?.sweep({ createdBefore: services.clock.now() - 30 * 60_000 })
          .catch((err) => log.warn('could not sweep capture containers', { err: errorMessage(err) }))
        // People's profile pictures from Slack: the ones missing or a week old, one lookup a second, then daily.
        stopAvatars = services.integrations?.avatars.start() ?? null
      }
      environments.start()
      // The VAPID keys exist from the first start, generated when they aren't configured (src/push).
      void push.keys().catch((err) => log.warn('web push keys unavailable', { err: errorMessage(err) }))
      if (opts.http === false) return { port: null }
      const port = opts.port ?? config.PORT
      const started = await new Promise<ServerType>((resolve, reject) => {
        // Hono would otherwise swap the global Request and Response for its own classes: a native fetch's response then
        // fails `instanceof Response`, and the MCP SDK reads an OAuth server's error as "[object Response]".
        const srv = serve({ fetch: app.fetch, port, hostname: config.HOST, overrideGlobalObjects: false }, () => resolve(srv))
        srv.once('error', reject)
      })
      server = started
      ws.injectWebSocket(started as Server)
      const addr = started.address() as AddressInfo | null
      const bound = addr?.port ?? port
      boundPort = bound
      log.info('listening', { host: config.HOST, port: bound })
      const previewPort = opts.previewPort === false ? null : await previews.listen(config.HOST, opts.previewPort)
      return { port: bound, previewPort }
    },
    stop(opts = {}) {
      stopping ??= (async () => {
        log.info('shutting down')
        live.close()
        stopPush()
        idleStopper.stop()
        keeper.stop()
        appKeeper.stop()
        stopAvatars?.()
        const closing = server
          ? new Promise<void>((resolve) => {
              server!.close(() => resolve())
              ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
            })
          : Promise.resolve()
        ws.wss.close()
        await previews.close().catch((err) => log.warn('preview listener close failed', { err: errorMessage(err) }))
        // Running jobs finish (or reach the timeout) while what they use is still open: MCP servers, environments,
        // terminals. Live, a run still working during a deploy found them closed before it was done.
        await workers?.stop(opts.timeoutMs ?? 30_000)
        thumbnails.close()
        appServing.close()
        terminals.close()
        environments.close()
        metrics.close()
        await mcp.close()
        tracker.close()
        assistant.service.asks.close()
        activity.close()
        await hookProvisioning?.close()
        await githubProvisioning?.close()
        setup.close()
        await setup.activity.idle()
        await closing.catch((err) => log.warn('http close failed', { err: errorMessage(err) }))
        await services.close()
        log.info('stopped')
      })()
      return stopping
    },
  }
}
