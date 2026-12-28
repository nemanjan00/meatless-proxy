/**
 * The contract between the standard library and the composition root. The
 * server builds `StdlibDeps` and calls `registerStdlib` and `registerPolicies`.
 */
import type { Artifacts, ViewFacts } from '@mp/artifacts'
import type { Apps } from '@mp/apps'
import type { Clock, EventBus, Json, Logger } from '@mp/core'
import type { Checklists } from '@mp/checklists'
import type { Chat, ChatAttachments, ImageDescriber } from '@mp/chat'
import type { ContainerRuntime } from '@mp/containers'
import type { Databases } from '@mp/databases'
import type { Directory, EmployeeNetwork } from '@mp/directory'
import type { Events, ScheduledTasks } from '@mp/events'
import type { FilesService } from '@mp/files'
import type { GitCache, PushPolicy } from '@mp/git'
import type { MemoryService } from '@mp/memory'
import type { Docs, Records } from '@mp/records'
import type { Sandbox } from '@mp/sandbox'
import type { Sessions } from '@mp/sessions'
import type { SkillSources, SkillTree, SkillsService } from '@mp/skills'
import type { Actor } from '@mp/store'
import type { UsageService } from '@mp/usage'

/** The harness's employee webhooks, as the webhooks.* tools use them (src/webhooks in the server). */
export interface StdlibWebhooks {
  list(employeeId: string): Promise<{ id: string }[]>
  create(body: Record<string, unknown>, actor: Actor): Promise<{ webhook: unknown }>
  update(id: string, body: Record<string, unknown>, actor: Actor): Promise<unknown>
}

/**
 * Shares of a port of a session's environment (`env.share`, the server's src/previews/shares.ts): who may open the
 * running app besides the session's readers. Shares are views as JSON (`id`, `url`, `previewUrl`, `status`,
 * `audience`, `expiresAt`, `personal` links for `people` shares, `publicUrl` for an approved public share, …).
 */
export interface StdlibPreviewShares {
  create(input: {
    sessionId: string
    employeeId: string
    port: number
    audience?: unknown
    people?: unknown
    /** For audience `slack_channel`: the Slack channel id. */
    slackChannel?: unknown
    expiresIn?: unknown
  }): Promise<Json>
  /** Revokes a share of this session (NotFoundError for any other). */
  revoke(id: string, sessionId: string, employeeId: string): Promise<Json>
  /** Takes one person off a `people` share of this session: their own link stops working. */
  revokePerson(id: string, contactId: string, sessionId: string, employeeId: string): Promise<Json>
  list(sessionId: string): Promise<Json[]>
  /** Whether public shares are allowed in this deployment (they still need an admin's approval). */
  publicAllowed(): boolean
}

export interface StdlibDeps {
  /** Employees' own webhooks: without it, the webhooks.* tools aren't registered. */
  webhooks?: StdlibWebhooks
  /** Shares of a port (env.share, env.unshare): without it, those tools aren't registered. */
  previewShares?: StdlibPreviewShares
  /**
   * The address to post for an app running in an environment's port: the preview's own origin
   * (`https://<env>-<port>.<PREVIEW_DOMAIN>/`). Anyone allowed opens it (the preview origin sends them to sign in and
   * back). Null, or without it: previews have no public address, and links go to the session's Preview tab.
   */
  previewUrl?: (envId: string, port: number) => string | null
  /**
   * The employee's full toolset (its allow and deny lists applied to every registered tool). Work a router
   * context starts gets this instead of the router's routing-only toolset. Optional: without it, new
   * sessions copy the caller's toolset.
   */
  toolsetFor?: (employeeId: string) => Promise<string[]>
  /**
   * The tools the model is offered now: `toolsetFor` minus those that can only fail at the moment, such as an
   * integration's tools while the employee has no token for it. tools.find and tools.load see only these, so a
   * session can't find and load a tool it would never be offered. Optional: without it, `toolsetFor`.
   */
  offeredToolsetFor?: (employeeId: string) => Promise<string[]>
  /**
   * The one person a shared session works for: the dashboard assistant's conversations (one per person, all
   * owned by one id). `proposals.status` then shows the proposals that person asked for, whoever drafted them (HR
   * drafts them for the assistant), never what the harness drafted; `null` (a shared
   * session whose person is unknown) shows none. Undefined, or without it: the session isn't shared, and it
   * sees every proposal its employee drafted.
   */
  sessionPersonFor?: (ctx: { employeeId: string; sessionId: string }) => Promise<string | null | undefined>
  records: Records
  docs: Docs
  sessions: Sessions
  events: Events
  chat: Chat
  directory: Directory
  memory: MemoryService
  skills: SkillsService
  /** Public skill sources: searching them, and proposing an install (absent: those tools say it isn't set up). */
  skillSources?: SkillSources
  /**
   * The skill tree (`/skills`): skills.load names a skill's folder and lists its files. Optional: without it
   * skills.load returns only the instructions and file names.
   */
  skillTree?: SkillTree
  /**
   * Whether employees may run scripts that skills ship (the `skills.run_scripts` feature flag, default off): only
   * ever inside an environment. skills.load says which. Default: off.
   */
  skillScripts?: () => Promise<boolean>
  /**
   * A conversation place's name without `#` (`slack:C0TEST0001` → `product`), for channel skills' "for #channel"
   * marks. Optional: harness channels are named from chat, others show their place.
   */
  placeName?: (place: string) => Promise<string | undefined>
  files: FilesService
  checklists: Checklists
  usage: UsageService
  /** Shareable artifacts (`artifacts.*`). Optional: without it those tools aren't registered. */
  artifacts?: Artifacts
  /** Apps (`apps.*`): server apps at a stable address that sleep when idle. Optional: without it those tools aren't registered. */
  apps?: Apps
  /** Databases employees read (`db.*`) and their saved queries (`queries.*`). Optional: without it those tools aren't registered. */
  databases?: Databases
  /**
   * Channel memberships for the artifact access check, so artifacts.get also reads what others shared where the
   * employee is (a channel it's in, its contact, the company), as people see it. Without it: only its own.
   */
  artifactViewFacts?: ViewFacts
  /** Origins artifact pages may load scripts, styles and fonts from (`ARTIFACT_CDNS`), for the tools' descriptions. */
  artifactCdns?: string[]
  /** Chat image attachments. Optional: without it chat.post and chat.reply take no attachments. */
  attachments?: ChatAttachments
  /**
   * Whether the model can see images (`MODEL_VISION`), with image.view's limits: images are
   * downscaled to `maxSide` pixels (PNG; default 1568) and refused over `maxBytes` (default 5 MB).
   * Off (the default): image.view says so.
   */
  vision?: { enabled: boolean; maxSide?: number; maxBytes?: number }
  /**
   * Saved image descriptions (`IMAGE_DESCRIBE`): image.view makes one on the first look (and returns
   * it, or only it with `describe_only`), chat.read on request. Optional: without it images have no
   * descriptions.
   */
  describer?: ImageDescriber
  /** Fetches pages for web.fetch. Default: `fetchPublic` (public hosts only); tests pass a fake. */
  webFetch?: import('./web-fetch.ts').WebFetcher
  /**
   * Summarizes a fetched page, or answers `question` from it, with one model call billed to the session
   * (web.fetch `summarize`). Optional: without it web.fetch returns text only.
   */
  summarize?: (input: {
    text: string
    question?: string
    source: string
    ctx: import('@mp/tools').ToolContext
  }) => Promise<string>
  /** Optional: without them the git and env tools aren't registered. */
  git?: GitCache
  containers?: ContainerRuntime
  /**
   * env.capture: screenshots and a video of an environment's app, by a short-lived browser on that environment's
   * network (`@mp/screenshots`). Optional: without it env.capture isn't registered.
   */
  envCapture?: import('@mp/screenshots').EnvCapturer
  /** Runs code for `code.run` (Python and Node kernels in a sandbox container). Optional: without it the code tools aren't registered. */
  sandbox?: Sandbox
  /**
   * The employee's SSH private key (its `SSH_PRIVATE_KEY` secret), used for git fetches and pushes
   * for the duration of each command. Optional: without it git runs with the harness's own credentials.
   */
  sshKeyFor?: (employeeId: string) => Promise<string | undefined>
  /**
   * Values of secrets an environment asked for by name (env.up `secrets`), in the employee's (and the
   * project's) scope, and the requester's own (keys they pasted into a message). Names the harness keeps for
   * itself (the integrations' tokens, the SSH key) are left out, like missing ones. Optional: without it
   * environments get no secrets.
   */
  envSecrets?: (
    names: string[],
    ctx: { employeeId: string; projectId?: string; requesterId?: string },
  ) => Promise<Record<string, string>>
  /**
   * Names of the secrets the person the work is for gave the employee themselves (keys pasted into a message,
   * still pending): env.up may set them on that person's behalf without an admin allowing the name.
   */
  ownSecrets?: (ctx: { employeeId: string; requesterId: string }) => Promise<string[]>
  /**
   * Keys people pasted into messages, for apps' secret config vars (`apps.config { secretFrom }`): one the employee
   * may use for this person, by name (its value never reaches the model), and whether a value is such a key (then it
   * is used by name, never passed as a value). Optional: without it `secretFrom` isn't available.
   */
  appSecrets?: {
    captured(
      ctx: { employeeId: string; requesterId?: string },
      name: string,
    ): Promise<{ value: string; senderContactId: string } | null>
    isCaptured(value: string): boolean
  }
  /**
   * Creates a project on a new repository the harness hosts itself (`local:<slug>`), with the employee as a
   * member (`projects.create_local`). Optional: without it that tool isn't registered.
   */
  localProjects?: {
    create(input: {
      name: string
      description?: string
      employeeId: string
      actor: Actor
    }): Promise<{ projectId: string; name: string; url: string; defaultBranch: string }>
    /** A local repository's branches (by slug), each with how far ahead of and behind the default branch it is. */
    branches?(slug: string): Promise<{
      defaultBranch: string
      branches: { name: string; sha: string; ahead: number; behind: number; subject: string; author: string; date: string }[]
    }>
    /** A directory of a ref of a local repository (default: its default branch); `path` relative to the root. */
    tree?(
      slug: string,
      opts?: { ref?: string; path?: string },
    ): Promise<{ path: string; ref: string; entries: { name: string; type: 'file' | 'dir'; size?: number }[] }>
    /**
     * The first files of an empty local repository (`projects.import_files`): its default branch moves to `branch`
     * by a fast-forward, only while it has no files. Returns the new head, or null when it has files by now.
     */
    startDefaultBranch?(slug: string, branch: string): Promise<{ sha: string } | null>
    /** A file of a ref of a local repository. Binary files and files over `maxBytes` come without content. */
    readFile?(
      slug: string,
      opts: { ref?: string; path: string; maxBytes?: number },
    ): Promise<{ path: string; ref: string; size: number; binary: boolean; tooLarge: boolean; content: string | null }>
  }
  /**
   * The company timezone (an IANA name, the `timezone` setting), used by `time.now` when the call
   * names none. Optional: without it, or when it returns nothing, `UTC`.
   */
  defaultTimezone?: () => Promise<string | undefined>
  /**
   * Scheduled tasks and follow-ups (`schedule.*`, `sessions.follow_up`). Optional: without it the stdlib
   * keeps them over `records` itself (the same records, so the server's scheduler still sees them).
   */
  scheduledTasks?: ScheduledTasks
  /**
   * Names a scheduled task from its instruction with one cheap model call (a few words for lists). Called
   * when a task or follow-up is created without a name; a failure, an empty answer or a slow call falls
   * back to a name made from the instruction, so creating one never waits on it for long or fails for it.
   * Optional: without it names are made from the instruction.
   */
  nameTask?: (input: TaskNameInput) => Promise<string>
  /** How long a `nameTask` call may take before the name is made from the instruction (ms). Default 10 s. */
  nameTaskTimeoutMs?: number
  /** Queues a run for execution (the server wires it to the runner). */
  enqueueRun: (runId: string, opts?: { priority?: number }) => Promise<void>
  /** Wakes a suspended run if its wait is satisfied. */
  wakeRun: (runId: string) => Promise<boolean>
  clock: Clock
  logger: Logger
  bus?: EventBus
  config: StdlibConfig
  /**
   * Reads and writes files inside session worktrees (`git.read_file`,
   * `git.write_file`, `git.list_files`). Default: the local filesystem
   * (`nodeWorktreeFs`). Paths are checked to stay inside the worktree before
   * this is called.
   */
  worktreeFs?: WorktreeFs
}

/** File access inside a worktree. `rel` is a normalized relative POSIX path (`''` is the root). */
export interface WorktreeFs {
  read(root: string, rel: string): Promise<string>
  write(root: string, rel: string, content: string): Promise<void>
  /** Writes bytes as they are (binary files). Optional: without it, binary files can't be copied into a checkout. */
  writeBytes?(root: string, rel: string, bytes: Uint8Array): Promise<void>
  /** Sets or clears a file's executable bits (git records them). Optional: without it, modes stay as they are. */
  setExecutable?(root: string, rel: string, executable: boolean): Promise<void>
  list(root: string, rel: string): Promise<{ name: string; type: 'file' | 'dir' }[]>
}

/**
 * How an employee turns "real forks" into tasks in its task system, stored in
 * `employee.taskSystem`. The task is created by calling a registered tool
 * (usually an MCP tool such as `mcp.linear.create_issue`).
 */
export interface TaskSystemConfig {
  /** The registered tool name, e.g. `mcp.linear.create_issue`. Or give `server` + `createTool`. */
  tool?: string
  server?: string
  createTool?: string
  /** Fixed arguments merged into every call, e.g. `{ teamId: 'T1' }`. */
  args?: Record<string, unknown>
  /** Argument names for the title and description. Default `title` and `description`. */
  titleArg?: string
  descriptionArg?: string
  /** Argument name for the parent task id, when the loop names one (`parentTaskId`). */
  parentArg?: string
  /** Where the created task's id is in the tool output (dot path). Default: `id`, then `identifier`. */
  idPath?: string
  /** Subject system for subscribing to the task. Default: `server`, or the tool name's second segment. */
  subjectSystem?: string
}

export interface StdlibConfig {
  /** Where session worktrees are created: `<worktreesRoot>/<sessionId>/<repo key>`. */
  worktreesRoot: string
  /** Branches employees may push to, and never push to. */
  pushPolicy: PushPolicy
  /**
   * Hosts environments and sandboxes may reach when neither the employee's `network` setting nor the
   * session's project names any (`DEFAULT_EGRESS`). Default: none.
   */
  defaultEgress?: string[]
  /**
   * Whether an employee's `direct` network setting gives a real, unproxied network
   * (`DOCKER_DIRECT_NETWORK`). Default true; false turns it into no network.
   */
  directNetwork?: boolean
  /** The network setting of an employee that has none (`DEFAULT_NETWORK`). Default `project`. */
  defaultNetwork?: EmployeeNetwork
  /** Environment profiles env.up offers by name (`ENV_PROFILES`). Default: `DEFAULT_ENV_PROFILES`. */
  envProfiles?: import('./env-profiles.ts').EnvProfile[]
  /**
   * The profile env.up uses when neither the call, the project nor a Dockerfile in the checkout
   * says (`ENV_DEFAULT_PROFILE`). Default `default`.
   */
  envDefaultProfile?: string
  /**
   * Where the employee files are on disk, one directory per employee (`<filesDir>/<employeeId>`, the
   * files volume's `FILES_DIR`). env.up mounts the employee's own at /files. Optional: without it (files
   * kept elsewhere) environments have no /files.
   */
  filesDir?: string
  /**
   * The most kept-alive environments (env.up `keepAlive`) one employee may have running
   * (`ENV_KEEP_ALIVE_MAX`). Default 3; 0 turns keepAlive off.
   */
  envKeepAliveMax?: number
  /**
   * Fork limits used when neither the usage service's defaults nor a limit record sets them. The
   * server passes its defaults to `@mp/usage` instead. `maxConcurrentSessions` is enforced by the runner.
   */
  defaults?: { maxFanOut?: number; maxDepth?: number; maxConcurrentSessions?: number }
  /**
   * Tools on demand (`TOOLS_ON_DEMAND`): sessions are offered their everyday tools and load the rest with
   * tools.find and tools.load, and the employee prompt lists what can be loaded. Default true; false
   * registers neither tool, and sessions are offered every tool of their toolset.
   */
  toolsOnDemand?: boolean
  /**
   * The harness's public address (`PUBLIC_URL`): links the tools give the model to post (previews, desktops,
   * shares) are absolute with it, so they open wherever they are posted. Without it they are paths.
   */
  publicUrl?: string
  /** Tool calls one code.run cell may make from its code (code mode, `CODE_MAX_TOOL_CALLS`). Default 200. */
  codeMaxToolCalls?: number
}

export interface PolicyConfig {
  /** A run that committed code must update docs (or say why not). Default true. */
  docsMaintenance?: boolean
  /** A run can't complete while required checklist items are open. Default true. */
  checklistGate?: boolean
  /** A router context's ephemeral runs must commit a one-line decision summary. Default true. */
  routerDecisions?: boolean
  /** Post a run's final answer in the chat thread it was asked in, if it didn't reply itself. Default true. */
  answerWhereAsked?: boolean
  /** Commit uncommitted worktree changes when a run ends. Default true. */
  commitOnStop?: boolean
  /** A run must update its session document before finishing. Default false. */
  sessionDocument?: boolean
  /** Messages between employees in a thread without a person, before deliveries pause. Default 20. */
  maxAiStreak?: number
  /** Remind a run working for a person to post a progress update after this many tool calls without one. Default 12; 0 off. */
  progressEvery?: number
  /** And at least this long since the person last heard anything. Default 2 minutes. */
  progressMinMs?: number
  /**
   * Block, once, a run a person's message started from ending (failed or done) while that person heard nothing from
   * it but an acknowledgement, to tell them how it ended. Default true.
   */
  tellOutcome?: boolean
  /** Keep response times on runs a person's message started (docs/spec.md#response-times). Default true. */
  responseTimes?: boolean
  /** A server's tool that failed on a missing SQL column or table gets a note to look the schema up. Default true. */
  sqlSchemaHints?: boolean
}

/** What `nameTask` names, and whose call it is (for usage). */
export interface TaskNameInput {
  instruction: string
  kind: 'task' | 'follow_up'
  employeeId: string
  requesterId?: string
  /** The session and run that asked for it, when an employee did. */
  sessionId?: string
  runId?: string
  /** Aborted when the call takes too long. */
  signal: AbortSignal
}
