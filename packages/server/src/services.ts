import { mkdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { createChat, createChatAttachments, type Chat, type ChatAttachments, type ImageDescriber } from '@mp/chat'
import { createChecklists, type Checklists } from '@mp/checklists'
import type { PushOptions } from './push/index.ts'
import type { ContainerRuntime } from '@mp/containers'
import { dockerRuntime } from '@mp/containers-docker'
import {
  createEventBus,
  createHooks,
  errorMessage,
  jsonLogger,
  systemClock,
  type Clock,
  type EventBus,
  type Hooks,
  type Json,
  type Logger,
  NotFoundError,
} from '@mp/core'
import { createDirectory, watchesChannel, type Directory, type Employee } from '@mp/directory'
import { createEvents, createScheduledTasks, type Events, type MpEvent, type ScheduledTasks } from '@mp/events'
import { createApps, type Apps } from '@mp/apps'
import { createArtifacts, type Artifacts } from '@mp/artifacts'
import { createEnvCapturer, createThumbnails, type EnvCapturer, type Screenshotter, type Thumbnails } from '@mp/screenshots'
import { artifactViewFacts } from './artifacts/index.ts'
import { artifactOriginLinks } from './artifacts/serve.ts'
import {
  SKILLS_DIR,
  SKILLS_OWNER,
  createFiles,
  directoryStorage,
  migrateFileRecords,
  type FileStorage,
  type FilesService,
} from '@mp/files'
import type { GitCache, LocalRepos } from '@mp/git'
import { gitCliLocalRepos } from '@mp/git-cli'
import { isManagedHub, type McpHub } from '@mp/mcp'
import { createMcpHub } from '@mp/mcp-sdk'
import { createMemory, type MemoryService } from '@mp/memory'
import { emptyUsage, type ModelClient } from '@mp/model'
import { openAiModel } from '@mp/model-openai'
import { memoryQueue, type Queue } from '@mp/queue'
import { bullmqQueue } from '@mp/queue-bullmq'
import { createDocs, createRecords, type Docs, type Records } from '@mp/records'
import { beforeDeliver, createRouter, type RecipientResolver, type Router } from '@mp/router'
import { afterModelCall, createRunner, type Runner } from '@mp/runner'
import type { SecretStore } from '@mp/secrets'
import { storeSecretStore } from '@mp/secrets-store'
import { createSandbox, type Sandbox } from '@mp/sandbox'
import { directNetworkName, networkFor, type ProcedureContexts, type ScheduleService } from '@mp/stdlib'
import { createSessions, type Session, type Sessions } from '@mp/sessions'
import type * as Api from '@mp/api'
import {
  SKILL_BLOBS_OWNER,
  type SkillSourceFetcher,
  type SkillSources,
  type SkillUploads,
  type SkillTree,
  type SkillsService,
  createSkillSources,
  createSkillUploads,
  createSkillTree,
  createSkills,
  githubFetcher,
  storageSkillBlobs,
} from '@mp/skills'
import { type Actor, memoryStore, type Store } from '@mp/store'
import { postgresStore, runMigrations } from '@mp/store-postgres'
import { createToolRegistry, registerMcpTools, type ToolLists, type ToolRegistry } from '@mp/tools'
import { createUsage, type UsageService } from '@mp/usage'
import pg from 'pg'
import { cacheMarkersOn, contextWindowFor, taskDefaultModel, type Config } from './config.ts'
import { imageLoader, resolveVision, type VisionSettings } from './attachments.ts'
import { webSummarizer } from './web-summary.ts'
import { taskNamer } from './schedules/names.ts'
import { buildDescriber, describedEvent, enqueueDescriptions } from './image-descriptions.ts'
import { createControl, type Control } from './control.ts'
import { wireMcpNotifications } from './mcp-in.ts'
import { enqueueOnIngest, withJobDefaults, QUEUES } from './queues.ts'
import { sessionModelResolver } from './session-model.ts'
import { DEFAULT_SETTINGS, SettingNames, createSettings, type Settings } from './settings.ts'
import { createFeatures, type Features, gatedSkillSources } from './features.ts'
import { countingLogger, HealthMonitor } from './health.ts'
import { limitDefaults, PricingStore, runLimitsFor } from './limits.ts'
import { loadStdlib, type StdlibModule } from './stdlib.ts'
import { employeeGit, type EmployeeGit } from './git-store.ts'
import { createIntegrations, type Integrations, type IntegrationsOptions } from './integrations/index.ts'
import { skillPlaceNamer } from './knowledge/skill-channels.ts'
import {
  createSlackSurfaces,
  defineSlackWelcomeKind,
  welcomeOnFirstMessage,
  wireSlackHomeRefresh,
} from './integrations/slack-home.ts'
import { createFeedback, type FeedbackService } from './feedback/index.ts'
import { defineSshFields, ensureSshKey, sshPrivateKey } from './ssh.ts'
import { envSecretValues } from './env-secrets.ts'
import {
  capturingEvents,
  createCapturedSecrets,
  maskingEntries,
  maskingLogger,
  stripKeys,
  type CapturedSecrets,
} from './captured-secrets.ts'
import { appSecretResolver } from './apps/secrets.ts'
import { appConfigSecrets, capturedForApp, isCapturedValue } from './apps/config.ts'
import { gitAncestry, gitSourceReader } from './apps/source.ts'
import { routerAdds, routerToolset } from './provision.ts'
import { ASSISTANT_EMPLOYEE_ID, ASSISTANT_ROLE, ASSISTANT_TOOL_PATTERN, ASSISTANT_TOOLSET } from './assistant/constants.ts'
import { createWantsFallback } from './integrations/fallback.ts'
import { Webhooks } from './webhooks/service.ts'
import { wireOutsiderDms } from './integrations/outsiders.ts'
import { DM_FOLLOW_MS, dmFollowSubject } from './integrations/policies.ts'
import { defineAuthKinds } from './auth/access.ts'
import type { AuthOptions } from './auth/index.ts'
import type { OAuthRoutesOptions } from './oauth/index.ts'
import { selfContainer } from './previews/self.ts'
import { previewsOff, publicPreviewOrigin, publicPreviewUrl } from './previews/origins.ts'
import { PreviewShares } from './previews/shares.ts'
import type { DatabaseAdapter } from '@mp/database'
import { elasticDatabase } from '@mp/database-elastic'
import { mongoDatabase } from '@mp/database-mongo'
import { postgresDatabase } from '@mp/database-postgres'
import { redisDatabase } from '@mp/database-redis'
import { createDatabases, type Databases, type QueryParam } from '@mp/databases'
import { createToolReader } from './live-tools.ts'
import { McpServers } from './mcp-servers/index.ts'
import { privateEvents, privateSessions, watchDmLinks } from './private-work.ts'
import { scheduledTaskRecipients } from './schedules/recipients.ts'
import { createLocalProjectForEmployee, startDefaultBranch } from './local-projects/index.ts'
import { waitForDatabase } from './wait-for-database.ts'

/** Integrations whose webhooks are per employee (an app each), by event source: the secret that sets one up. */
const SLACK_SOURCE = 'integration:slack'
const GITLAB_SOURCE = 'integration:gitlab'

/** A message that says nothing to act on: emoji, mentions and punctuation only, or a short thanks or ok. */
export function isAcknowledgement(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const rest = text
    .replace(/<[@#!][^>]*>/g, ' ')
    .replace(/:[\w+-]+:/g, ' ')
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f/gu, ' ')
    .replace(/[^\p{L}\p{N}+]+/gu, ' ')
    .trim()
    .toLowerCase()
  return (
    rest.length === 0 ||
    /^(ok|okay|k|kk|thx|thanks|thank you|thanks a lot|ty|tnx|lol|haha|nice|great|cool|\+1|yes|yep|yup|no|nope|done|sure|np|got it)$/.test(
      rest,
    )
  )
}
const OWN_COPY_SECRETS: Record<string, string> = {
  [SLACK_SOURCE]: 'SLACK_SIGNING_SECRET',
  'integration:telegram': 'TELEGRAM_WEBHOOK_SECRET',
  'integration:whatsapp': 'WHATSAPP_PHONE_NUMBER_ID',
}

/** Replacements for adapters and ambient services, mostly for tests. */
export interface AppOverrides {
  /**
   * Page thumbnails' screenshots (src/thumbnails): null turns captures off; another one replaces the container's
   * (tests). Default: headless Chromium through the container runtime, when it has one.
   */
  screenshotter?: Screenshotter | null
  /**
   * env.capture's browser (docs/spec.md "Capturing a UI change"): null turns it off; another one replaces the
   * container's (tests). Default: headless Chromium (SCREENSHOT_IMAGE) on the environment's network.
   */
  envCapturer?: EnvCapturer | null
  /** How long a thumbnail's subject waits for more changes before it is captured (ms). Default 5 s. */
  thumbnailDebounceMs?: number
  store?: Store
  queue?: Queue
  model?: ModelClient
  mcpHub?: McpHub
  git?: GitCache
  /** The harness's own repositories (local projects). Default: the git CLI on LOCAL_REPOS_DIR. */
  localRepos?: LocalRepos
  containers?: ContainerRuntime
  /** Where employee files live. Default: `directoryStorage` on FILES_DIR. */
  fileStorage?: FileStorage
  /** What employees' databases are read with. Default: Postgres, Redis, MongoDB and Elasticsearch. */
  databaseAdapters?: DatabaseAdapter[]
  secrets?: SecretStore
  clock?: Clock
  logger?: Logger
  bus?: EventBus
  /** `false` skips the standard library (tests of the bare wiring). Default: load it when it is available. */
  stdlib?: boolean
  /** Integration options (fetch and base URL overrides for tests). */
  integrations?: IntegrationsOptions
  /** Sign-in options (an OIDC `fetch` for tests, rate limits). */
  auth?: AuthOptions
  /** OAuth for MCP clients: rate limits, for tests (src/oauth). */
  oauth?: OAuthRoutesOptions
  /** Web Push: how a push is sent (tests pass a fake; default the `web-push` package, src/push). */
  push?: PushOptions
  /** How public skill sources are read. Default: GitHub (tests pass `fakeSkillSource`). */
  skillFetcher?: SkillSourceFetcher
  /** Runs after the services are wired and before bootstrap: register extra tools or hooks. */
  setup?: (services: Services) => void | Promise<void>
}

export interface Services {
  config: Config
  clock: Clock
  logger: Logger
  bus: EventBus
  hooks: Hooks
  store: Store
  queue: Queue
  model: ModelClient
  mcpHub: McpHub | null
  git: GitCache
  /** The per-employee git stores behind `git` (null when a git cache was injected). */
  gitStores: EmployeeGit | null
  /** The harness's own bare repositories, for local projects (src/local-projects). */
  localRepos: LocalRepos
  containers: ContainerRuntime | null
  /** env.capture's browser next to an environment, when the container runtime can run one. */
  envCapturer: EnvCapturer | null
  /** code.run's sandboxes, when containers are enabled and SANDBOX_ENABLED. */
  sandbox: Sandbox | null
  secrets: SecretStore
  /** Keys people pasted into messages, saved as pending secrets (src/captured-secrets.ts). */
  capturedSecrets: CapturedSecrets
  records: Records
  docs: Docs
  directory: Directory
  memory: MemoryService
  skills: SkillsService
  /** Public skill sources: the catalog, installing and updating (docs/spec.md "Public skill sources"). */
  skillSources: SkillSources
  /** Packs of skills uploaded as a zip. */
  skillUploads: SkillUploads
  /** Every enabled skill as a read-only folder under /skills, synced from the records (src/skill-tree.ts). */
  skillTree: SkillTree
  files: FilesService
  /** Ingesting enqueues the event for routing. */
  events: Events
  /** The same, without enqueueing (for direct deliveries). */
  rawEvents: Events
  sessions: Sessions
  checklists: Checklists
  chat: Chat
  /** Chat image attachments, on the files volume (src/attachments.ts). */
  attachments: ChatAttachments
  /** Whether the model can see images (MODEL_VISION), and the image limits. */
  vision: VisionSettings
  /** Saved image descriptions (IMAGE_DESCRIBE, src/image-descriptions.ts). */
  describer: ImageDescriber
  tools: ToolRegistry
  usage: UsageService
  /** The pricing the ledger uses: Settings → Pricing, `PRICING`, the built-in table (src/limits.ts). */
  pricing: PricingStore
  settings: Settings
  /** Feature flags: Settings → Features (src/features.ts). */
  features: Features
  /** Errors logged, runs finished and the model's state, lately (src/health.ts). */
  health: HealthMonitor
  control: Control
  router: Router
  runner: Runner
  /** The model a session's runs call now, and where it comes from (src/session-model.ts). */
  sessionModel: (session: Session) => Promise<Api.SessionModel>
  /** The stdlib module, when it is available and enabled. */
  stdlib: StdlibModule | null
  /** Procedure contexts: build, check, rebuild and start (from the stdlib; null without it). */
  procedureContexts: ProcedureContexts | null
  /**
   * What a session did and waits for (its last outcome, what it produced, its document's first line,
   * `waitingFor`), as the session tools show it (from the stdlib; null without it).
   */
  sessionOutcome: ((session: Session) => Promise<Api.SessionOutcome>) | null
  /**
   * The dashboard assistant's prompt as a conversation should see it now (src/assistant): set when the assistant
   * is registered. Undefined when it is current.
   */
  assistantPrompt?: (session: Session, stored: string) => Promise<string | undefined>
  /** Scheduled tasks and follow-ups, as records (docs/spec.md#scheduled-tasks). */
  scheduledTasks: ScheduledTasks
  /** Creating, running and cancelling them, with their sessions (from the stdlib; null without it). */
  schedules: ScheduleService | null
  /** Tool names registered from `MCP_SERVERS` servers. */
  mcpTools: string[]
  /** MCP servers added at runtime (src/mcp-servers), null when the hub can't add servers. */
  mcpServers: McpServers | null
  /** The databases employees read, set up by admins, and their saved queries. */
  databases: Databases
  /** Employees' own incoming webhooks (src/webhooks). */
  webhooks: Webhooks
  /** The first-party integrations (Slack, Linear, GitLab, GitHub, Telegram), null when none is enabled. */
  integrations: Integrations | null
  /** Explicit feedback on employees' replies: 👍, 👎, saved notes (src/feedback, docs/spec.md#feedback-on-replies). */
  feedback: FeedbackService
  /** Shares of a port of an environment: `/p/<id>` links (src/previews/shares.ts, docs/spec.md "Sharing a port"). */
  previewShares: PreviewShares
  /** Shareable artifacts (docs/spec.md#artifacts): their versions' bytes on the files volume, under `artifacts/`. */
  artifacts: Artifacts
  /** Apps (docs/spec.md "Apps"): deployed server apps with a stable address, releases and scale-to-zero (src/apps). */
  apps: Apps
  /** Pictures of artifacts' and apps' pages (docs/spec.md "Page thumbnails"): bytes on the files volume under `thumbnails/`. */
  thumbnails: Thumbnails
  /** Postgres pool, when the store is Postgres. */
  pool: pg.Pool | null
  /** The employee's router session, or the default router. */
  routerSessionFor(employeeId?: string): Promise<string | null>
  toolListsFor(employeeId: string): Promise<ToolLists>
  /** Closes adapters (queue, MCP, store), in that order. */
  close(): Promise<void>
}

/** The `defaultModel` of the client used when no provider is configured. */
export const NO_MODEL = 'none'

/** A model client that refuses every call, for deployments without a configured provider. */
function missingModel(): ModelClient {
  return {
    defaultModel: NO_MODEL,
    async complete() {
      throw new Error('no model provider configured (set OPENAI_BASE_URL, OPENAI_API_KEY and MODEL)')
    },
  }
}

/** Wires every adapter and service. This is the only place that knows the concrete adapters. */
export async function buildServices(config: Config, o: AppOverrides = {}): Promise<Services> {
  const clock = o.clock ?? systemClock
  // Every logged error counts towards the error rate (src/health.ts): the deep health check and the error alert.
  const health = new HealthMonitor(clock)
  // Keys people paste into messages (src/captured-secrets.ts): set once the secret store is up, masked in every log line.
  let captured: CapturedSecrets | null = null
  const logger = maskingLogger(
    countingLogger(o.logger ?? jsonLogger(config.LOG_LEVEL, { service: 'vegan' }), () => health.noteError()),
    <T>(x: T): T => (captured ? captured.redactNow(x) : x),
  )
  const bus = o.bus ?? createEventBus({ logger, now: () => clock.now() })
  const hooks = createHooks()
  const offHealth = health.wire(bus, hooks)

  // ── Store ────────────────────────────────────────────────────────────────
  let pool: pg.Pool | null = null
  let store: Store
  if (o.store) store = o.store
  else if (config.DATABASE_URL) {
    pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 })
    pool.on('error', (err) => logger.error('postgres pool error', { err: errorMessage(err) }))
    const schema = config.DATABASE_SCHEMA ?? 'public'
    await waitForDatabase(pool, logger)
    const { applied } = await runMigrations({ pool, schema, logger })
    if (applied.length) logger.info('migrations applied', { applied })
    store = await postgresStore({ pool, schema, bus, clock, logger })
  } else store = memoryStore({ bus, clock })
  // Histories never keep a pasted key's value, whatever wrote the entry.
  store = maskingEntries(store, () => captured)

  // ── Queue ────────────────────────────────────────────────────────────────
  const baseQueue =
    o.queue ??
    (config.REDIS_URL
      ? bullmqQueue({ connection: config.REDIS_URL, prefix: config.REDIS_PREFIX ?? 'mp', bus, logger })
      : memoryQueue({ bus, logger }))
  const queue = withJobDefaults(baseQueue, {
    [QUEUES.runs]: { attempts: config.RUN_ATTEMPTS, backoffMs: config.RUN_BACKOFF_MS },
    [QUEUES.events]: { attempts: 5, backoffMs: 1000 },
  })

  // ── Model ────────────────────────────────────────────────────────────────
  const model =
    o.model ??
    (config.OPENAI_BASE_URL && config.MODEL
      ? openAiModel({
          baseUrl: config.OPENAI_BASE_URL,
          apiKey: config.OPENAI_API_KEY ?? '',
          model: config.MODEL,
          logger,
          clock,
          cacheMarkers: cacheMarkersOn(config),
        })
      : missingModel())

  // ── Secrets ──────────────────────────────────────────────────────────────
  let secretsKey = config.SECRETS_KEY
  if (!secretsKey) {
    secretsKey = randomBytes(24).toString('hex')
    logger.warn('SECRETS_KEY is not set: using an ephemeral key, stored secrets will not survive a restart')
  }
  const secrets = o.secrets ?? storeSecretStore({ store, key: secretsKey, clock })

  // ── Git (one store per employee) and containers ──────────────────────────
  let git: GitCache
  let gitStores: EmployeeGit | null = null
  if (o.git) git = o.git
  else {
    mkdirSync(config.GIT_CACHE_DIR, { recursive: true })
    gitStores = employeeGit({
      root: config.GIT_CACHE_DIR,
      localReposDir: config.LOCAL_REPOS_DIR,
      logger: logger.child({ component: 'git' }),
      clock,
    })
    git = gitStores
  }
  const localRepos =
    o.localRepos ?? gitCliLocalRepos({ root: config.LOCAL_REPOS_DIR, logger: logger.child({ component: 'local-repos' }), clock })
  const containers =
    o.containers ??
    (config.DOCKER_ENABLED
      ? dockerRuntime({
          ...(config.DOCKER_SOCKET ? { socketPath: config.DOCKER_SOCKET } : {}),
          namePrefix: config.DOCKER_NAME_PREFIX,
          desktopImage: config.DESKTOP_IMAGE,
          ...selfContainer(config),
          logger,
          clock,
        })
      : null)

  // env.capture: headless Chromium from the screenshot image, on the captured environment's network.
  const envCapturer =
    o.envCapturer !== undefined
      ? o.envCapturer
      : containers?.spawn
        ? createEnvCapturer({
            runtime: containers,
            image: config.SCREENSHOT_IMAGE,
            logger: logger.child({ component: 'env-capture' }),
          })
        : null

  // ── Domain ───────────────────────────────────────────────────────────────
  const records = createRecords({ store, bus })
  const docs = createDocs(records)
  const directory = createDirectory({ records, clock })
  defineSshFields(records)
  defineAuthKinds(records)
  const memory = createMemory({ records, clock })
  const skills = createSkills({ records })
  // Employee files live on disk (the files volume); only sharing grants are records.
  const fileStorage = o.fileStorage ?? directoryStorage({ root: config.FILES_DIR })
  const files = createFiles({
    records,
    storage: fileStorage,
    bus,
    clock,
    tmpTtlMs: config.FILES_TMP_TTL_DAYS * 86_400_000,
    logger: logger.child({ component: 'files' }),
    // The skill tree, read-only at /skills for every employee.
    skillsOwner: SKILLS_OWNER,
  })
  // Installed skill files, content-addressed on the files volume (never mounted), and the tree made from the records.
  const skillBlobs = storageSkillBlobs(fileStorage, SKILL_BLOBS_OWNER)
  const skillTree = createSkillTree({
    skills,
    storage: fileStorage,
    blobs: skillBlobs,
    owner: SKILLS_OWNER,
    dir: SKILLS_DIR,
    logger: logger.child({ component: 'skill-tree' }),
  })
  // Every change to a skill or pack re-syncs it; the reconcile job (src/skill-tree.ts) catches up the rest.
  skillTree.watch(bus)
  await migrateFileRecords({ records: store.records, storage: fileStorage, logger: logger.child({ component: 'files' }) })
  // Work from direct messages is private: marked when it happens (src/private-work.ts).
  const privacy = { records, logger: logger.child({ component: 'privacy' }) }
  captured = createCapturedSecrets({
    records,
    secrets,
    key: secretsKey,
    clock,
    logger: logger.child({ component: 'captured-secrets' }),
    async allowInEnvironments(employeeId, name) {
      const e = await directory.employees.require(employeeId)
      const allowed = e.data.envSecrets ?? []
      if (!allowed.includes(name)) await directory.employees.update(employeeId, { envSecrets: [...allowed, name] })
    },
  })
  const capturedSecrets = captured
  // People's messages are screened before they're stored: pasted keys become pending secrets (src/captured-secrets.ts).
  const rawEvents = privateEvents(
    capturingEvents(createEvents({ records, clock, bus }), capturedSecrets, {
      records,
      logger: logger.child({ component: 'captured-secrets' }),
      // Settings → Features "Catch keys pasted in chat" (`features` is made below; read only per message).
      enabled: () => features.enabled('secrets.capture'),
    }),
    privacy,
  )
  const events = enqueueOnIngest(rawEvents, queue, logger)
  const sessions = privateSessions(createSessions({ records, clock, bus }), privacy)
  const scheduledTasks = createScheduledTasks({ records, clock })
  // Employees don't take DMs from people outside the company unless set to (src/integrations/outsiders.ts).
  wireOutsiderDms({ hooks, directory, sessions, logger })
  const webhooks = new Webhooks({
    records,
    secrets,
    directory,
    events,
    clock,
    logger: logger.child({ component: 'webhooks' }),
    ...(config.PUBLIC_URL ? { publicUrl: config.PUBLIC_URL } : {}),
  })
  watchDmLinks(bus, sessions, privacy)
  // Shares of a port (src/previews/shares.ts): env.share and the session's Preview tab.
  const previewsUp = previewsOff(config, !!containers?.previewTarget) === null
  const previewShares = new PreviewShares({
    records,
    sessions,
    directory,
    containers: containers ?? null,
    clock,
    logger: logger.child({ component: 'preview-shares' }),
    publicUrl: config.PUBLIC_URL,
    publicShares: config.PREVIEW_PUBLIC_SHARES,
    secretsKey: config.SECRETS_KEY,
    bus,
    // The app's own address on the preview origin, for links people open (src/previews/origins.ts).
    previewOriginOf: (envId, port) => (previewsUp ? publicPreviewOrigin(config, { envId, port }) : null),
    previewUrlOf: (envId, port) => (previewsUp ? publicPreviewUrl(config, { envId, port }) : null),
  })
  /** A share as env.share and env.status see it: its links (keys included: the employee hands them out), people's names. */
  const shareForModel = async (r: Awaited<ReturnType<PreviewShares['create']>>) => {
    const v = previewShares.view(r, { withKey: true })
    if (v.personal)
      for (const p of v.personal as { contactId: string; name?: string }[]) {
        const name = (await directory.contacts.get(p.contactId).catch(() => null))?.data.name
        if (name) p.name = name
      }
    return v as unknown as Json
  }
  /** A share of this session (NotFoundError for any other's: an employee manages its own sessions' shares). */
  const ownShare = async (id: string, sessionId: string) => {
    const r = await previewShares.get(id)
    if (!r || r.data.sessionId !== sessionId) throw new NotFoundError('share', id)
    return r
  }
  const checklists = createChecklists({ records, sessions, clock, bus })
  // Chat attachments live on the files volume too, under `attachments/`, apart from employees' files.
  const attachments = createChatAttachments({
    records,
    storage: fileStorage,
    clock,
    logger: logger.child({ component: 'attachments' }),
    limits: { maxBytes: config.CHAT_ATTACHMENT_MAX_BYTES, maxPerMessage: config.CHAT_ATTACHMENTS_PER_MESSAGE },
  })
  // Artifacts' versions are copied onto the files volume too, under `artifacts/`, where no employee tool reaches.
  const databases = createDatabases({
    records,
    secrets,
    adapters: o.databaseAdapters ?? [postgresDatabase(), redisDatabase(), mongoDatabase(), elasticDatabase()],
    // Made at the first call: the registry and the employees' lists come later.
    callTool: (...a) =>
      createToolReader({
        tools,
        secrets,
        toolListsFor,
        effectFor: (name, employeeId) => mcpServers?.effectFor(name, employeeId),
        redact: (x) => (captured ? captured.redactNow(x) : x),
        clock,
        logger,
      })(...a),
    clock,
    logger,
    bus,
  })
  const artifacts = createArtifacts({
    records,
    storage: fileStorage,
    files,
    clock,
    bus,
    logger: logger.child({ component: 'artifacts' }),
    publicLinks: config.ARTIFACTS_PUBLIC_LINKS,
    publicApproval: config.ARTIFACTS_PUBLIC_APPROVAL,
    // Live panels: the employee's saved queries, run on its databases.
    liveQueries: {
      async get(employeeId, name) {
        const { data: q, version } = await databases.queries.get(employeeId, name)
        const { name: saved, database, tool, rows, query, params } = q
        return {
          name: saved,
          revision: version,
          ...(database ? { database } : {}),
          ...(tool ? { tool } : {}),
          ...(rows ? { rows } : {}),
          query,
          params,
        }
      },
      check: (q, args) => databases.queries.check(q.params as QueryParam[], args),
      run: (employeeId, q, args, limits) =>
        databases.queries.runCopy(employeeId, { ...q, params: q.params as QueryParam[] }, args, limits),
    },
    // Who a whiteboard's notes @mention: its employee's handle (and name, without spaces).
    boardOwner: async (employeeId) => {
      const e = await directory.employees.get(employeeId).catch(() => null)
      const handles = [e?.data.handle, e?.data.name?.split(/\s+/)[0]].filter((h): h is string => !!h)
      return { ...(e?.data.name ? { name: e.data.name } : {}), handles: [...new Set(handles)] }
    },
    ...(config.PREVIEW_PORT || config.PREVIEW_DOMAIN ? { originLinks: artifactOriginLinks(config) } : {}),
    limits: { maxBytes: config.ARTIFACT_MAX_BYTES },
    ...(config.PUBLIC_URL ? { publicUrl: config.PUBLIC_URL } : {}),
  })
  // Apps: release snapshots on the files volume under `apps/`, a container each while they run (src/apps).
  const appGitDeps = {
    git,
    directory,
    worktreesRoot: config.WORKTREES_DIR,
    sshKeyFor: async (employeeId: string) => (await sshPrivateKey({ secrets }, employeeId)) ?? undefined,
  }
  const ancestry = gitAncestry(appGitDeps)
  const apps = createApps({
    records,
    storage: fileStorage,
    files,
    runtime: containers,
    clock,
    bus,
    logger: logger.child({ component: 'apps' }),
    config: {
      ...(config.APPS_DOMAIN ? { domain: config.APPS_DOMAIN.toLowerCase() } : {}),
      scheme: config.PUBLIC_URL?.startsWith('http:') ? 'http' : 'https',
      maxRunning: config.APPS_MAX_RUNNING,
      memoryMb: config.APPS_MEMORY_MB,
      idleMinutes: config.APPS_IDLE_MINUTES,
      publicApps: config.APPS_PUBLIC,
      defaultImage: config.APPS_DEFAULT_IMAGE,
      instanceId: `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`,
    },
    readGit: gitSourceReader(appGitDeps),
    // Its own secret config vars: the secret store, scoped to the app (src/apps/config.ts).
    configSecrets: appConfigSecrets(secrets),
    // Deploy on push never goes back to an older commit than the one serving.
    isAncestor: async (app, older, newer) =>
      'repo' in app.data.source ? ancestry({ employeeId: app.data.runAs, repo: app.data.source.repo, older, newer }) : null,
    secretValues: appSecretResolver({ directory, secrets, logger: logger.child({ component: 'apps' }) }),
  })
  // Set once vision is known (below); `upload` mode queues a describe job per posted image.
  let describer: ImageDescriber | null = null
  const chat = createChat({
    records,
    events,
    clock,
    bus,
    attachments,
    onAttachments: enqueueDescriptions(queue, () => describer, logger),
    async resolveName(name) {
      const emp = await directory.employees.byHandle(name)
      if (emp) return { type: 'employee', employeeId: emp.id, contactId: emp.data.contactId }
      const c = await directory.contacts.byHandle('mp', name)
      if (c) return c.data.kind === 'ai' ? null : { type: 'person', contactId: c.id }
      return null
    },
    resolveSessionSlug: async (employeeId, slug) => (await sessions.bySlug(employeeId, slug))?.id ?? null,
    // A key pasted into a harness chat message is saved for the person who sent it, for any employee working for them.
    async screenText(text, { author, channelId }) {
      if (author.kind !== 'contact') return text
      if (!(await features.enabled('secrets.capture'))) return text
      try {
        const dm = (await records.get<{ dm?: boolean }>('channel', channelId))?.data.dm === true
        return (await capturedSecrets.screen(text, { contactId: author.id, source: 'chat', shared: !dm })).value
      } catch (err) {
        logger.error('a chat message could not be screened for keys: they are removed without being saved', {
          channelId,
          err: errorMessage(err),
        })
        return stripKeys(text)
      }
    },
  })
  const tools = createToolRegistry()
  const sandbox =
    containers && config.SANDBOX_ENABLED
      ? createSandbox({
          runtime: containers,
          files,
          image: config.SANDBOX_IMAGE,
          clock,
          logger: logger.child({ component: 'sandbox' }),
          ...(config.FILES_VOLUME ? { filesVolume: config.FILES_VOLUME } : {}),
          user: config.SANDBOX_USER,
          maxTimeoutMs: config.CODE_MAX_TIMEOUT_S * 1000,
          bus,
          limits: { cpus: config.SANDBOX_CPUS, memoryMb: config.SANDBOX_MEMORY_MB, pids: config.SANDBOX_PIDS },
          // No project: the employee's own list, its direct network, or DEFAULT_EGRESS.
          egress: async (id) => {
            const emp = await directory.employees.get(id)
            const net = networkFor({
              network: emp?.data.network,
              fallback: config.DEFAULT_EGRESS,
              direct: config.DOCKER_DIRECT_NETWORK,
              defaultNetwork: config.DEFAULT_NETWORK,
            })
            return net.direct ? { direct: directNetworkName(emp?.key ?? id) } : net.allow
          },
          idleMs: config.SANDBOX_IDLE_MINUTES * 60_000,
          nameFor: async (id) => (await directory.employees.get(id))?.key ?? id,
          namePrefix: config.DOCKER_NAME_PREFIX,
        })
      : null
  const settings = createSettings(records)
  // Feature flags (src/features.ts): Settings → Features, defaulting from FEATURES_OFF.
  const features = createFeatures({ settings, clock, off: config.FEATURES_OFF })
  const skillUploads = createSkillUploads({ skills, blobs: skillBlobs, clock })
  // Public skill sources: the admins' list (a setting), or the deployment default; read with an optional token.
  const skillSources = gatedSkillSources(
    features,
    createSkillSources({
      skills,
      fetcher:
        o.skillFetcher ??
        githubFetcher({
          token: async () => (await secrets.resolve(['GITHUB_TOKEN'], {})).GITHUB_TOKEN ?? config.GITHUB_TOKEN,
        }),
      sources: async () => (await settings.get<string[]>(SettingNames.skillSources)) ?? config.SKILL_SOURCES,
      clock,
      blobs: skillBlobs,
      logger: logger.child({ component: 'skill-sources' }),
    }),
  )
  // Pricing and deployment limit defaults that work without configuration (src/limits.ts).
  const pricing = new PricingStore({ settings, env: config.PRICING, logger, now: () => clock.now() })
  await pricing.load()
  const usage = createUsage({ records, clock, bus, pricing: () => pricing.current(), defaults: limitDefaults(config) })

  const employeeCache = new Map<string, { at: number; employee: Employee | null }>()
  const employee = async (id: string) => {
    const hit = employeeCache.get(id)
    if (hit && clock.now() - hit.at < 1000) return hit.employee
    const e = await directory.employees.get(id)
    employeeCache.set(id, { at: clock.now(), employee: e })
    return e
  }

  // An edited employee (a new router context, say) is read fresh, not from the cache.
  bus.subscribe<{ kind: string; id: string }>('record.changed', (m) => {
    if (m.payload.kind === 'employee') employeeCache.delete(m.payload.id)
  })

  const routerSessionFor = async (employeeId?: string): Promise<string | null> => {
    if (employeeId) {
      const e = await employee(employeeId)
      if (e?.data.routerSessionId) return e.data.routerSessionId
      // A known employee without a router context yet: its work never goes to another employee's router.
      if (e) return null
    }
    const def = await settings.get<string>(SettingNames.defaultRouter)
    return typeof def === 'string' ? def : null
  }

  const baseToolLists = async (employeeId: string): Promise<ToolLists> => {
    const e = await employee(employeeId)
    return { allow: e?.data.toolAllow ?? [], deny: e?.data.toolDeny ?? [] }
  }
  // Another employee's MCP servers' tools are denied (src/mcp-servers).
  let mcpServers: McpServers | null = null
  // Set once the integrations exist (below); until then no integration tools are hidden.
  let integrationsForTools: Integrations | null = null
  const toolListsFor = async (employeeId: string): Promise<ToolLists> => {
    // The dashboard assistant (src/assistant) has its own tools and nothing else; nobody else ever has them.
    if (employeeId === ASSISTANT_EMPLOYEE_ID) return { allow: [...ASSISTANT_TOOLSET], deny: [] }
    const lists = await baseToolLists(employeeId)
    const hidden = [...(mcpServers?.hiddenFor(employeeId) ?? []), ASSISTANT_TOOL_PATTERN]
    return { ...lists, deny: [...lists.deny, ...hidden] }
  }
  /**
   * What the runner offers the model, at each call: the lists above, minus the tools of integrations
   * the employee has no token for (they can only fail). Not used for toolsets fixed at creation, so a
   * token set later brings the tools back without a new session.
   * An integration's hiding pattern is `mcp.<name>.*`; a config MCP server with that name owns the
   * namespace instead (its tools replaced the integration's at registration), so it isn't hidden.
   */
  const integrationPattern = /^mcp\.([^.]+)\.\*$/
  const configServerNames = new Set(config.MCP_SERVERS.map((s) => s.name))
  const offeredToolListsFor = async (employeeId: string): Promise<ToolLists> => {
    const lists = await toolListsFor(employeeId)
    const hidden = ((await integrationsForTools?.hiddenToolsFor(employeeId).catch(() => [])) ?? []).filter((p) => {
      const m = integrationPattern.exec(p)
      return !m || !configServerNames.has(m[1]!)
    })
    // Without a database, the tools that read one only cost context (queries.* also go through read tools).
    if (!(await databases.list(employeeId)).length) hidden.push('db.*')
    return hidden.length ? { ...lists, deny: [...lists.deny, ...hidden] } : lists
  }

  const projectOf = async (session: Session): Promise<string | undefined> => {
    const linked = await records.linked({ kind: 'session', id: session.id }, { kind: 'project' })
    return linked[0]?.record.id
  }

  // Chat channel members receive the channel's messages like a subscription (docs/spec.md#creating-channels).
  const channelMembers: RecipientResolver = async (event) => {
    if (event.data.source !== 'chat') return []
    const channelId = (event.data.payload as { channelId?: unknown } | undefined)?.channelId
    if (typeof channelId !== 'string') return []
    const members = await chat.members(channelId)
    return members
      .filter((m) => m.kind === 'session')
      .map((m) => ({ sessionId: m.id, reason: 'member' as const, expectedToAct: false, trusted: true, fork: false }))
  }

  // A person's new message in a Slack or Telegram DM goes to the session that last posted there while that
  // session is working, or for a few minutes after it posted (src/integrations/policies.ts followDm); otherwise
  // the router, which can forward it to that session when it's about the same thing.
  const dmFollower: RecipientResolver = async (event) => {
    const dm = dmFollowSubject(event.data)
    if (!dm) return []
    const subs = await rawEvents.subscriptions.forSubject(dm)
    const latest = subs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    if (!latest) return []
    const session = await sessions.get(latest.data.sessionId)
    if (!session || session.data.status === 'done' || session.data.status === 'abandoned') return []
    // Only while it's working (a run queued, running or waiting) or just posted: live, an hour that every reply
    // started again sent all of a person's new questions to one session, past the router.
    const recent = clock.now() - Date.parse(latest.updatedAt) <= DM_FOLLOW_MS
    if (!recent && !(await sessions.activeContinuingRun(session.id))) return []
    // Each employee's app has its own DMs: only its own sessions follow them.
    if (event.data.employeeId && session.data.employeeId !== event.data.employeeId) return []
    return [
      {
        sessionId: session.id,
        reason: 'subscription',
        expectedToAct: true,
        trusted: true,
        fork: false,
        subscriptionId: latest.id,
      },
    ]
  }

  // A webhook event whose rule sends it to a session (src/webhooks): there, as untrusted input. A session
  // that's gone or done leaves it to the router.
  const webhookRoute: RecipientResolver = async (event) => {
    if (!event.data.source.startsWith('webhook:')) return []
    const route = (event.data.payload as { route?: { type?: unknown; sessionId?: unknown } } | undefined)?.route
    if (route?.type !== 'session' || typeof route.sessionId !== 'string') return []
    const session = await sessions.get(route.sessionId)
    if (!session || session.data.status === 'done' || session.data.status === 'abandoned') return []
    if (event.data.employeeId && session.data.employeeId !== event.data.employeeId) return []
    return [{ sessionId: session.id, reason: 'trigger', expectedToAct: true, trusted: false, fork: false }]
  }

  const hasOwnCopies = async (source: string, employeeId: string) => {
    const name = OWN_COPY_SECRETS[source]
    if (!name) return false
    return (await secrets.list()).some((m) => m.name === name && m.scope.type === 'employee' && m.scope.id === employeeId)
  }

  // Employees watching the channel a message was posted in (docs/spec.md#watched-channels).
  const watchersOf = async (event: MpEvent): Promise<string[]> => {
    if (event.data.type !== 'message.posted' && event.data.type !== 'message.replied') return []
    const p = event.data.payload as Record<string, unknown> | undefined
    const where =
      event.data.source === 'chat' && typeof p?.channelId === 'string'
        ? { source: 'chat' as const, id: p.channelId }
        : event.data.source === SLACK_SOURCE && typeof p?.channel === 'string'
          ? { source: 'slack' as const, id: p.channel, ...(typeof p.channel_name === 'string' ? { name: p.channel_name } : {}) }
          : null
    if (!where) return []
    // Nothing for a watcher: a message for someone else (it mentions only others), or a bare acknowledgement.
    // Live, watched channels' chatter was most of what the router read, almost all of it ending in NO_REPLY.
    if (p?.addressedToOthers === true || isAcknowledgement(p?.text)) return []
    const employees = (await directory.employees.list({ limit: 10_000 })).items.filter((e) => e.data.watch?.length)
    if (!employees.length) return []
    // AI employees talking in a watched channel don't wake each other (people and other bots do).
    const actor = event.data.actorContactId ? await directory.contacts.get(event.data.actorContactId) : null
    if (actor && actor.data.kind !== 'person') return []
    const name = where.source === 'chat' ? (await chat.getChannel(where.id))?.data.name : where.name
    const out: string[] = []
    for (const e of employees) {
      if (!e.data.watch!.some((w) => watchesChannel(w, { ...where, ...(name ? { name } : {}) }))) continue
      // With its own app, an employee watches through its own copy of the message.
      const copyFor = event.data.employeeId
      if (copyFor && copyFor !== e.id && (await hasOwnCopies(event.data.source, e.id))) continue
      out.push(e.id)
    }
    return out
  }

  // Explicit feedback on employees' replies (src/feedback): recorded before an event is routed (src/workers.ts).
  const feedback = createFeedback({
    records,
    chat,
    sessions,
    directory,
    memory,
    clock,
    logger: logger.child({ component: 'feedback' }),
    reactions: config.FEEDBACK_REACTIONS,
  })

  /** The model set on an employee's record (Settings → Employees), if any. */
  const employeeModel = async (employeeId: string) => (await directory.employees.get(employeeId))?.data.model?.trim() || undefined
  const router = createRouter({
    events: rawEvents,
    sessions,
    queue,
    hooks,
    bus,
    logger: logger.child({ component: 'router' }),
    clock,
    watchBatchMs: config.WATCH_BATCH_MS,
    routerSessionFor,
    procedureContext: async (procedureId) => (await directory.procedures.get(procedureId))?.data.contextSessionId ?? null,
    // A scheduled task's firing goes to its session (src/schedules/recipients.ts).
    resolvers: [
      channelMembers,
      scheduledTaskRecipients(scheduledTasks, {
        sessions,
        toolsetFor: async (employeeId) => tools.allowed(await toolListsFor(employeeId)).map((t) => t.name),
        ...(taskDefaultModel(config) ? { defaultModel: taskDefaultModel(config) } : {}),
        employeeModel,
        logger: logger.child({ component: 'schedules' }),
      }),
      dmFollower,
      webhookRoute,
    ],
    // An employee with its own webhook secret for an integration (e.g. its own Slack app) gets its own copy of
    // every event there, so its sessions skip other employees' copies.
    hasOwnCopies,
    // Chat events show the saved descriptions of their images (made after the event was stored), and a feedback
    // reaction on an employee's message says what it is, as information (src/feedback).
    prepareEvent: async (event) => feedback.annotate(await describedEvent(attachments)(event)),
    // Employees in a chat thread (their sessions posted in it, or it tagged them, e.g. an alert) hear a person's
    // untagged follow-up there.
    watchersOf,
    // Unclaimed GitLab and GitHub builds and pushes, and merge or pull requests and comments not about the employee, cost a router
    // run each for nothing (src/integrations/fallback.ts).
    wantsFallback: createWantsFallback({ sessions, directory, records }),
    // A fork of a router context does the work: it gets the employee's full toolset, not the routing-only one.
    forkToolset: async (context) =>
      context.data.meta?.role === 'router'
        ? tools.allowed(await toolListsFor(context.data.employeeId)).map((t) => t.name)
        : undefined,
    participantsOf: async (event) => {
      const p = event.data.payload as { threadId?: unknown; messageId?: unknown } | undefined
      if (event.data.source !== 'chat' || event.data.type !== 'message.replied' || typeof p?.threadId !== 'string') return []
      const employees = new Set<string>()
      for (const m of await chat.thread(p.threadId)) {
        if (m.id === p.messageId) continue
        for (const tag of m.data.tags) if (tag.type === 'employee' || tag.type === 'session') employees.add(tag.employeeId)
        if (m.data.author.kind !== 'session') continue
        const employeeId = (await sessions.get(m.data.author.id))?.data.employeeId
        if (employeeId) employees.add(employeeId)
      }
      return [...employees]
    },
    isHuman: async (event) => {
      const id = event.data.actorContactId
      if (!id) return false
      return (await directory.contacts.get(id))?.data.kind === 'person'
    },
  })

  // A session's own untagged chat messages are nobody else's business: they don't fall back to the router.
  hooks.on(beforeDeliver, ({ event, delivery }) => {
    if (delivery.reason !== 'fallback' || event.data.source !== 'chat') return undefined
    const author = (event.data.payload as { author?: { kind?: string } } | undefined)?.author
    return author?.kind === 'session' ? { skip: 'a session message nobody subscribed to' } : undefined
  })

  const vision = await resolveVision(config, model, logger)
  describer = buildDescriber({
    records,
    attachments,
    model,
    sessions,
    usage,
    clock,
    bus,
    logger: logger.child({ component: 'describe' }),
    mode: config.IMAGE_DESCRIBE,
    modelName: config.IMAGE_DESCRIBE_MODEL,
    vision,
  })
  /** The employee prompt a session should see now; set once the stdlib is registered. */
  let sessionPrompt: ((session: Session, stored: string) => Promise<string | undefined>) | undefined
  /**
   * The toolset a session should have now, so sessions started before a tool existed (or was allowed)
   * get it: the employee's full toolset, or its routing one for a router context. Undefined keeps a
   * deliberately narrowed toolset: a template's, a procedure context's, one marked `toolsetFixed`, or
   * one given explicitly that holds under half of what the employee has (a full one from before a few
   * tools were added still holds most of them).
   */
  const currentToolset = async (session: Session): Promise<string[] | undefined> => {
    if (!services.stdlib) return undefined
    // The dashboard assistant's conversations follow its toolset (src/assistant), also those started before a tool joined it.
    if (session.data.employeeId === ASSISTANT_EMPLOYEE_ID && session.data.meta?.role === ASSISTANT_ROLE)
      return ASSISTANT_TOOLSET.filter((n) => tools.get(n))
    const fixed = (x: Session) => !!(x.data.meta?.toolsetFixed || x.data.meta?.procedureContext)
    if (fixed(session) || session.data.meta?.role === 'router-retired') return undefined
    const root = session.data.rootId && session.data.rootId !== session.id ? await sessions.get(session.data.rootId) : session
    if (root && fixed(root)) return undefined
    for (const x of new Set([session, root])) {
      const tpl = x?.data.template ? await sessions.getTemplate(x.data.template.id) : null
      if (tpl?.data.toolset?.length) return undefined
    }
    const lists = await toolListsFor(session.data.employeeId)
    const want = session.data.meta?.role === 'router' ? routerToolset(services, lists) : tools.allowed(lists).map((t) => t.name)
    const have = new Set(session.data.toolset)
    return want.filter((n) => have.has(n)).length * 2 >= want.length ? want : undefined
  }
  const sessionModel = sessionModelResolver({
    routerModel: config.ROUTER_MODEL,
    assistantModel: config.ASSISTANT_MODEL,
    employeeModel,
    defaultModel: () => model.defaultModel,
  })
  const runner = createRunner({
    sessions,
    tools,
    model,
    vision: vision.enabled,
    loadImage: imageLoader({ attachments, storage: fileStorage, maxSide: vision.maxSide, maxBytes: vision.maxBytes }),
    queue,
    hooks,
    secrets,
    bus,
    clock,
    logger: logger.child({ component: 'runner' }),
    toolListsFor: offeredToolListsFor,
    currentToolset,
    // Tools on demand: a session that can load tools (tools.load in its toolset) is offered its core set and what it loaded.
    // The session's pin, else ROUTER_MODEL for a router context (a fork of one does the work: it has no router role),
    // ASSISTANT_MODEL for the assistant, else the employee's own model, else MODEL (src/session-model.ts).
    modelFor: async (session) => (await sessionModel(session)).name,
    // A router context's model sees its latest decision lines only (the oldest go in chunks, see routerLogView).
    viewHistory: (session, history) =>
      session.data.meta?.role === 'router' && services.stdlib ? services.stdlib.routerLogView(history) : history,
    onDemand: (session) => (config.TOOLS_ON_DEMAND ? services.stdlib?.onDemandFor(session.data.toolset) : undefined),
    currentPrompt: async (session, stored) =>
      session.data.employeeId === ASSISTANT_EMPLOYEE_ID
        ? services.assistantPrompt?.(session, stored)
        : sessionPrompt
          ? sessionPrompt(session, stored)
          : undefined,
    projectOf,
    maxSteps: config.MAX_STEPS,
    maxNestedCalls: config.CODE_MAX_TOOL_CALLS_PER_RUN,
    limitsFor: runLimitsFor(usage),
    ...(config.MAX_TOKENS ? { maxTokens: config.MAX_TOKENS } : {}),
    contextWindow: contextWindowFor(config),
    compactAt: config.CONTEXT_COMPACT_AT,
    contextNearAt: config.CONTEXT_NEAR_AT,
    contextNotes: config.CONTEXT_NOTES,
    compactKeep: config.CONTEXT_COMPACT_KEEP,
    contextBoundaryAt: config.CONTEXT_BOUNDARY_AT,
    toolResultMaxChars: config.TOOL_RESULT_MAX_CHARS,
    toolTimeoutMs: Math.round(config.TOOL_TIMEOUT_S * 1000),
    // A scheduled task's own session (continuing runs) is compacted before a run once it grows past a size.
    compactBeforeRun: (run, session) =>
      config.TASK_COMPACT_TOKENS > 0 && run.data.mode === 'continuing' && typeof session.data.meta?.scheduledTaskId === 'string'
        ? config.TASK_COMPACT_TOKENS
        : undefined,
  })

  const control = createControl({
    settings,
    sessions,
    hooks,
    bus,
    clock,
    logger,
    enqueueRun: (runId, priority) => runner.enqueue(runId, priority !== undefined ? { priority } : {}),
  })

  // ── MCP hub: MCP_SERVERS, and servers added at runtime (src/mcp-servers) ──
  let mcpHub: McpHub | null = o.mcpHub ?? null
  if (!mcpHub) {
    mcpHub = createMcpHub({
      servers: config.MCP_SERVERS.map((s) => ({
        name: s.name,
        transport: s.transport,
        ...(s.command ? { command: s.command } : {}),
        ...(s.args ? { args: s.args } : {}),
        ...(s.url ? { url: s.url } : {}),
        ...(s.env ? { env: s.env } : {}),
        ...(s.secrets ? { secrets: s.secrets } : {}),
      })),
      resolveSecrets: (names, server) =>
        mcpServers?.isRuntime(server.name) ? mcpServers.resolveSecrets(names, server) : secrets.resolve(names, {}),
      authProviderFor: (server) => mcpServers?.authProviderFor(server),
      logger: logger.child({ component: 'mcp' }),
      clock,
      clientInfo: { name: 'vegan', version: '0.0.0' },
    })
  }

  const services: Services = {
    config,
    clock,
    logger,
    bus,
    hooks,
    store,
    queue,
    model,
    mcpHub,
    git,
    gitStores,
    localRepos,
    containers,
    envCapturer,
    sandbox,
    secrets,
    capturedSecrets,
    records,
    docs,
    directory,
    memory,
    skills,
    skillSources,
    skillUploads,
    skillTree,
    files,
    events,
    rawEvents,
    sessions,
    checklists,
    chat,
    attachments,
    vision,
    describer,
    tools,
    usage,
    pricing,
    settings,
    features,
    health,
    control,
    router,
    runner,
    sessionModel,
    stdlib: null,
    procedureContexts: null,
    sessionOutcome: null,
    scheduledTasks,
    schedules: null,
    mcpTools: [],
    mcpServers: null,
    databases,
    webhooks,
    integrations: null,
    feedback,
    previewShares,
    artifacts,
    apps,
    thumbnails: createThumbnails({ records, storage: fileStorage, clock, logger: logger.child({ component: 'thumbnails' }) }),
    pool,
    routerSessionFor,
    toolListsFor,
    async close() {
      offHealth()
      await queue.close().catch((e) => logger.warn('queue close failed', { err: errorMessage(e) }))
      await sandbox?.close().catch((e) => logger.warn('sandbox close failed', { err: errorMessage(e) }))
      await services.integrations?.close().catch((e) => logger.warn('integrations close failed', { err: errorMessage(e) }))
      await mcpServers?.close().catch((e) => logger.warn('mcp servers close failed', { err: errorMessage(e) }))
      await databases.close().catch((e) => logger.warn('databases close failed', { err: errorMessage(e) }))
      await mcpHub?.close().catch((e) => logger.warn('mcp close failed', { err: errorMessage(e) }))
      await bus.idle().catch(() => {})
      gitStores?.close()
      if (!o.store) await store.close().catch((e) => logger.warn('store close failed', { err: errorMessage(e) }))
      if (pool) await pool.end().catch(() => {})
    },
  }

  // ── Standard library and policies ────────────────────────────────────────
  const stdlib = o.stdlib === false ? null : await loadStdlib()
  if (stdlib) {
    mkdirSync(config.WORKTREES_DIR, { recursive: true })
    const deps = {
      records,
      docs,
      sessions,
      events,
      chat,
      directory,
      memory,
      skills,
      skillSources,
      skillTree,
      // Settings → Features "Run skill scripts" (off by default): what skills.load says about a skill's scripts.
      skillScripts: () => features.enabled('skills.run_scripts'),
      // "for #channel" on channel skills: a harness channel's name, or Slack's (src/knowledge/skill-channels.ts).
      placeName: (place: string) => skillPlaceNamer(services)(place),
      files,
      checklists,
      usage,
      databases,
      attachments,
      artifacts,
      apps,
      artifactViewFacts: artifactViewFacts(services),
      artifactCdns: config.ARTIFACT_CDNS,
      vision: { enabled: vision.enabled, maxSide: vision.maxSide, maxBytes: vision.maxBytes },
      describer,
      // web.fetch summarize: one model call, billed to the session's run.
      summarize: webSummarizer({ model, modelName: config.WEB_SUMMARY_MODEL, sessions, usage }),
      // Scheduled tasks made without a name: one short model call names them (src/schedules/names.ts).
      ...(config.TASK_NAMES === 'model'
        ? {
            nameTask: taskNamer({
              enabled: () => features.enabled('schedules.modelNames'),
              model,
              modelName: config.TASK_NAME_MODEL ?? config.ROUTER_MODEL,
              sessions,
              usage,
            }),
          }
        : {}),
      git,
      ...(containers ? { containers } : {}),
      ...(envCapturer ? { envCapture: envCapturer } : {}),
      // Work a router context starts gets the employee's full toolset, not the router's routing-only one.
      toolsetFor: async (employeeId: string) => tools.allowed(await toolListsFor(employeeId)).map((t) => t.name),
      // tools.find and tools.load: not an integration's tools while the employee has no token for it (they can only fail).
      offeredToolsetFor: async (employeeId: string) => tools.allowed(await offeredToolListsFor(employeeId)).map((t) => t.name),
      // The dashboard assistant is one id shared by everyone's conversations: proposals.status shows a
      // conversation only its person's proposals (src/assistant).
      sessionPersonFor: async ({ employeeId, sessionId }: { employeeId: string; sessionId: string }) => {
        if (employeeId !== ASSISTANT_EMPLOYEE_ID) return undefined
        const person = (await sessions.get(sessionId))?.data.meta?.assistantFor
        return typeof person === 'string' ? person : null
      },
      webhooks: {
        list: (employeeId: string) => webhooks.list(employeeId),
        create: (body: Record<string, unknown>, actor: Actor) => webhooks.create(body, actor),
        update: (id: string, body: Record<string, unknown>, actor: Actor) => webhooks.update(id, body, actor),
      },
      ...(sandbox ? { sandbox } : {}),
      // env.share / env.unshare / env.status: shares of a port, as the session's employee (src/previews/shares.ts).
      previewShares: {
        create: async (input: {
          sessionId: string
          employeeId: string
          port: number
          audience?: unknown
          people?: unknown
          slackChannel?: unknown
          expiresIn?: unknown
        }) => shareForModel(await previewShares.create({ ...input, by: { kind: 'employee', id: input.employeeId } })),
        revoke: async (id: string, sessionId: string, employeeId: string) =>
          shareForModel(await previewShares.revoke((await ownShare(id, sessionId)).id, `employee:${employeeId}`)),
        revokePerson: async (id: string, contactId: string, sessionId: string, employeeId: string) =>
          shareForModel(
            await previewShares.revokePerson((await ownShare(id, sessionId)).id, contactId, `employee:${employeeId}`),
          ),
        list: async (sessionId: string) => Promise.all((await previewShares.forSession(sessionId)).map(shareForModel)),
        publicAllowed: () => previewShares.publicAllowed,
      },
      // The address to post for a running app: the preview's own origin (src/previews/origins.ts).
      previewUrl: (envId: string, port: number) => (previewsUp ? publicPreviewUrl(config, { envId, port }) : null),
      sshKeyFor: async (employeeId: string) => (await sshPrivateKey({ secrets }, employeeId)) ?? undefined,
      // env.up secrets: the ones an admin allowed for the employee, never the harness's own (src/env-secrets).
      envSecrets: (names: string[], ctx: { employeeId: string; projectId?: string; requesterId?: string }) =>
        envSecretValues(secrets, names, ctx),
      // Keys the person the work is for pasted into a message (src/captured-secrets.ts): theirs to use by name.
      ownSecrets: (ctx: { employeeId: string; requesterId: string }) =>
        capturedSecrets.usableNames(ctx.employeeId, ctx.requesterId),
      // apps.config { secretFrom }: such a key, by name, as an app's secret config var (src/apps/config.ts).
      appSecrets: {
        captured: (ctx: { employeeId: string; requesterId?: string }, name: string) => capturedForApp(services, ctx, name),
        isCaptured: (value: string) => isCapturedValue(capturedSecrets, value),
      },
      // projects.create_local: a project on a repository the harness hosts, the employee a member (src/local-projects).
      localProjects: {
        create: (input: Parameters<typeof createLocalProjectForEmployee>[1]) => createLocalProjectForEmployee(services, input),
        branches: async (slug: string) => ({
          defaultBranch: await localRepos.defaultBranch(slug),
          branches: await localRepos.branches(slug),
        }),
        // projects.read_file / list_files: any ref of a local repository, without a checkout.
        tree: (slug: string, o?: { ref?: string; path?: string }) => localRepos.tree(slug, o),
        readFile: (slug: string, o: { ref?: string; path: string; maxBytes?: number }) => localRepos.readFile(slug, o),
        // projects.import_files into an empty repository: its default branch moves to the import (src/local-projects).
        startDefaultBranch: (slug: string, branch: string) => startDefaultBranch(services, slug, branch),
      },
      defaultTimezone: async () => (await settings.get<string>(SettingNames.timezone)) || DEFAULT_SETTINGS.timezone,
      scheduledTasks,
      enqueueRun: (runId: string, opts?: { priority?: number }) => runner.enqueue(runId, opts ?? {}),
      wakeRun: (runId: string) => runner.wake(runId),
      clock,
      logger: logger.child({ component: 'stdlib' }),
      bus,
      config: {
        worktreesRoot: config.WORKTREES_DIR,
        pushPolicy: { protected: ['main', 'master', 'production', 'release/**'], allow: ['mp/**'] },
        defaultEgress: config.DEFAULT_EGRESS,
        directNetwork: config.DOCKER_DIRECT_NETWORK,
        defaultNetwork: config.DEFAULT_NETWORK,
        ...(config.ENV_PROFILES?.length ? { envProfiles: config.ENV_PROFILES } : {}),
        ...(config.ENV_DEFAULT_PROFILE ? { envDefaultProfile: config.ENV_DEFAULT_PROFILE } : {}),
        // Environments get the employee's own files at /files, when they are on disk here.
        ...(o.fileStorage ? {} : { filesDir: config.FILES_DIR }),
        envKeepAliveMax: config.ENV_KEEP_ALIVE_MAX,
        toolsOnDemand: config.TOOLS_ON_DEMAND,
        // Links the model gets (previews, desktops, shares) are absolute with it.
        ...(config.PUBLIC_URL ? { publicUrl: config.PUBLIC_URL } : {}),
        codeMaxToolCalls: config.CODE_MAX_TOOL_CALLS,
      },
    }
    const names = stdlib.registerStdlib(tools, deps)
    stdlib.registerPolicies(hooks, deps)
    stdlib.registerUsagePolicies(hooks, deps)
    stdlib.registerRouterPolicies(hooks, deps)
    services.stdlib = stdlib
    sessionPrompt = (session, stored) => stdlib.currentSessionPrompt(deps, session, stored)
    services.procedureContexts = stdlib.createProcedureContexts(tools, deps)
    services.sessionOutcome = (session) => stdlib.sessionOutcome(deps, session)
    services.schedules = stdlib.scheduleService(deps)
    logger.debug('stdlib registered', { tools: names.length })
  } else {
    // Without the stdlib's usage policy, still keep the ledger.
    hooks.on(afterModelCall, async ({ run, session, response, model: modelName }) => {
      const u = response.usage ?? emptyUsage()
      await usage.record({
        runId: run.id,
        sessionId: session.id,
        rootSessionId: session.data.rootId,
        employeeId: session.data.employeeId,
        ...(run.data.requesterId ? { requesterId: run.data.requesterId } : {}),
        model: modelName,
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        cachedTokens: u.cachedTokens,
        reasoningTokens: u.reasoningTokens,
        totalTokens: u.totalTokens,
      })
      return undefined
    })
  }

  // ── First-party integrations (src/integrations) ──────────────────────────
  if (config.INTEGRATIONS.length) {
    const baseUrls = {
      ...(config.GITLAB_BASE_URL ? { gitlab: config.GITLAB_BASE_URL } : {}),
      ...(config.GITHUB_BASE_URL ? { github: config.GITHUB_BASE_URL } : {}),
      ...(config.TELEGRAM_API_URL ? { telegram: config.TELEGRAM_API_URL } : {}),
      ...o.integrations?.baseUrls,
    }
    services.integrations = await createIntegrations(
      {
        tools,
        hooks,
        bus,
        secrets,
        events,
        sessions,
        directory,
        records,
        files,
        ...(config.PUBLIC_URL ? { publicUrl: config.PUBLIC_URL } : {}),
        clock,
        logger,
        // Slack as a home: the Home tab, unfurls and the welcome (src/integrations/slack-home.ts).
        slackSurfaces: (employeeId) => (employeeId ? createSlackSurfaces(services, employeeId) : undefined),
        onSlackEvent: welcomeOnFirstMessage(services),
        // Integrations behind a feature flag (src/features.ts): Telegram.
        isEnabled: async (name) => (name === 'telegram' ? features.enabled('integrations.telegram') : true),
      },
      { enabled: config.INTEGRATIONS, ...o.integrations, baseUrls },
    )
    integrationsForTools = services.integrations
    if (services.integrations.specs.slack) {
      defineSlackWelcomeKind(records)
      wireSlackHomeRefresh(services)
    }
  }

  // ── MCP tools and notifications ──────────────────────────────────────────
  if (mcpHub) {
    const byName = new Map(config.MCP_SERVERS.map((s) => [s.name, s]))
    wireMcpNotifications({
      hub: mcpHub,
      events,
      directory,
      servers: config.MCP_SERVERS,
      logger: logger.child({ component: 'mcp' }),
      runtime: (hubName) => {
        const r = mcpServers?.recordOf(hubName)
        return r
          ? {
              name: r.data.name,
              ...(r.data.events ? { events: r.data.events } : {}),
              ...(r.data.employeeId ? { employeeId: r.data.employeeId } : {}),
            }
          : undefined
      },
    })
    if ('start' in mcpHub && typeof (mcpHub as { start?: unknown }).start === 'function') {
      const results = await (mcpHub as { start(): Promise<{ server: string; ok: boolean; error?: string }[]> }).start()
      for (const r of results) if (!r.ok) logger.warn('mcp server did not connect', { server: r.server, error: r.error })
    }
    for (const server of mcpHub.servers()) {
      try {
        const names = await registerMcpTools(tools, mcpHub, {
          server,
          effectOf: (s, tool) => byName.get(s)?.effects?.[tool] ?? byName.get(s)?.effect ?? 'non_idempotent',
        })
        services.mcpTools.push(...names)
      } catch (err) {
        logger.warn('mcp tools could not be listed', { server, err: errorMessage(err) })
      }
    }
  }
  if (isManagedHub(mcpHub)) {
    const hub = mcpHub
    mcpServers = new McpServers({
      records,
      secrets,
      tools,
      hub,
      directory,
      sessions,
      bus,
      clock,
      logger,
      configServers: config.MCP_SERVERS,
      configStatus: (name) => (hub.servers().includes(name) ? hub.status(name) : null),
      configTools: () => services.mcpTools,
      reservedNames: () => Object.keys(services.integrations?.specs ?? {}),
      baseToolLists,
      routerKeeps: (name) => routerAdds(services.stdlib, name),
      ...(config.PUBLIC_URL ? { publicUrl: config.PUBLIC_URL } : {}),
    })
    services.mcpServers = mcpServers
    // Connects in the background: a slow server doesn't hold up the start (await `mcpServers.start()` to wait).
    mcpServers.start().catch((err) => logger.error('mcp servers could not be loaded', { err: errorMessage(err) }))
  }

  // Every employee gets its own SSH keypair when it is created, however it is created.
  bus.subscribe<{ kind: string; id: string; op: string }>('record.changed', async (m) => {
    if (m.payload.kind !== 'employee' || m.payload.op !== 'create') return
    await ensureSshKey(services, m.payload.id).catch((err) =>
      logger.error('could not create the ssh keypair', { employeeId: m.payload.id, err: errorMessage(err) }),
    )
  })

  await o.setup?.(services)
  return services
}
