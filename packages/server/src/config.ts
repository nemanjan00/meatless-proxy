import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseEgressEntry } from '@mp/containers'
import { checkSchedule } from '@mp/events'
import { contextWindowOf } from '@mp/model'
import { errorMessage } from '@mp/core'
import { parseFeedbackReactions } from './feedback/index.ts'
import { parseTrustProxy, type TrustProxy } from './http/client-address.ts'
import { z } from 'zod'

/**
 * All configuration, from environment variables (and `.env` in development).
 * Validated once at startup; an invalid value stops startup with a message
 * naming the variable. Secret values are never included in messages.
 */

const bool = (def: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return def
      if (typeof v === 'boolean') return v
      const s = v.trim().toLowerCase()
      if (['1', 'true', 'yes', 'on'].includes(s)) return true
      if (['0', 'false', 'no', 'off'].includes(s)) return false
      ctx.addIssue({ code: 'custom', message: 'must be true/false (or 1/0, yes/no, on/off)' })
      return z.NEVER
    })

const optStr = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()))

const url = (protocols: string[]) =>
  optStr.refine(
    (v) => {
      if (v === undefined) return true
      try {
        return protocols.includes(new URL(v).protocol)
      } catch {
        return false
      }
    },
    `must be a URL (${protocols.join(' or ')})`,
  )

/** Per-server mapping of MCP notifications to events. */
const mcpEventMapping = z.object({
  /** The notification method, e.g. `notifications/resources/updated`. `*` matches every method. */
  method: z.string().min(1),
  /** Event type; defaults to the method. */
  type: z.string().optional(),
  /** Dot path into params for the subject id, e.g. `uri` or `issue.identifier`. */
  subjectFrom: z.string().optional(),
  /** The subject's system; defaults to the server name. */
  subjectSystem: z.string().optional(),
  /** Dot path into params for a stable external id (used for the dedupe key). */
  idFrom: z.string().optional(),
  /** Dot path into params for the actor's handle in `subjectSystem` (resolved to a contact). */
  actorFrom: z.string().optional(),
  /** Dot path into params for a short text shown to the model. */
  textFrom: z.string().optional(),
})

export const mcpServerSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, _ and - only'),
  transport: z.enum(['stdio', 'http']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  secrets: z.record(z.string(), z.string()).optional(),
  /** Effect class of the server's tools, default `non_idempotent`; per tool with `effects`. */
  effect: z.enum(['read', 'idempotent', 'non_idempotent']).optional(),
  effects: z.record(z.string(), z.enum(['read', 'idempotent', 'non_idempotent'])).optional(),
  /** Mapping of notifications to events. Unmapped notifications still become events. */
  events: z.array(mcpEventMapping).optional(),
  /** Employee whose triggers handle this server's events. */
  employee: z.string().optional(),
})

export type McpServerEntry = z.infer<typeof mcpServerSchema>
export type McpEventMapping = z.infer<typeof mcpEventMapping>

const priceSchema = z.object({
  inputPerM: z.number().nonnegative(),
  outputPerM: z.number().nonnegative(),
  cachedInputPerM: z.number().nonnegative().optional(),
})

/** A non-negative number, or undefined when unset or empty; `0` means off where the variable says so. */
const optNum = optStr.transform((v, ctx) => {
  if (v === undefined) return undefined
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) {
    ctx.addIssue({ code: 'custom', message: 'must be a non-negative number' })
    return z.NEVER
  }
  return n
})

/** A non-negative number with a default when unset or empty. */
const numOr = (def: number) => optNum.transform((v) => v ?? def)

const jsonOrFile = (what: string) =>
  optStr.transform((v, ctx) => {
    if (v === undefined) return undefined
    let text = v
    if (!v.startsWith('[') && !v.startsWith('{')) {
      const path = resolve(v)
      if (!existsSync(path)) {
        ctx.addIssue({ code: 'custom', message: `${what}: not JSON, and no file at ${path}` })
        return z.NEVER
      }
      text = readFileSync(path, 'utf8')
    }
    try {
      return JSON.parse(text) as unknown
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: `${what}: invalid JSON (${e instanceof Error ? e.message : String(e)})` })
      return z.NEVER
    }
  })

export const configSchema = z.object({
  NODE_ENV: optStr,
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: optStr.transform((v) => v ?? '0.0.0.0'),
  DATABASE_URL: url(['postgres:', 'postgresql:']),
  /** Postgres schema holding the tables. Default `public`. */
  DATABASE_SCHEMA: optStr.refine((v) => v === undefined || /^[a-z_][a-z0-9_]*$/.test(v), 'must be a plain identifier'),
  REDIS_URL: url(['redis:', 'rediss:']),
  /** Redis key prefix for the queues. Default `mp`. */
  REDIS_PREFIX: optStr,
  OPENAI_BASE_URL: url(['http:', 'https:']),
  OPENAI_API_KEY: optStr,
  MODEL: optStr,
  /**
   * The model of router contexts, on the same provider: they only decide where work goes, so a cheaper one
   * often does. The work they start uses the employee's model, else MODEL. Default: the employee's model, else MODEL.
   */
  ROUTER_MODEL: optStr,
  /**
   * How long a watched channel's message waits (ms) before the router looks at it, so the messages of a burst in one
   * conversation go to one router call (a digest posted as forty replies made forty calls). It waits at most four
   * times this from the first. 0 looks at each at once.
   */
  WATCH_BATCH_MS: z.coerce.number().int().min(0).max(60_000).default(8000),
  /** The model of the dashboard assistant (same provider). Default: MODEL. */
  ASSISTANT_MODEL: optStr,
  /** Where the docs the assistant and the Docs page read live (a checkout's root, with docs/). Default: this checkout's. */
  DOCS_ROOT: optStr,
  SECRETS_KEY: optStr.refine((v) => v === undefined || v.length >= 16, 'must be at least 16 characters'),
  DATA_DIR: optStr.transform((v) => resolve(v ?? './.data/app')),
  GIT_CACHE_DIR: optStr,
  WORKTREES_DIR: optStr,
  /** The harness's own git repositories (local projects): `<LOCAL_REPOS_DIR>/<slug>.git`. Default `<DATA_DIR>/repos`. */
  LOCAL_REPOS_DIR: optStr,
  DOCKER_ENABLED: bool(false),
  DOCKER_SOCKET: optStr,
  /**
   * Prefix of every Docker container and network this deployment makes (and its `mp.deployment` label): two
   * deployments on one Docker host need different ones, e.g. `mp-e2e-`. Default `mp-`.
   */
  DOCKER_NAME_PREFIX: optStr
    .transform((v) => v ?? 'mp-')
    .refine(
      (v) => /^mp-[a-z0-9-]*$/.test(v) && v.endsWith('-') && v.length <= 12,
      'must start with mp-, end with -, use a-z, 0-9 and - only, and be at most 12 characters (e.g. mp-e2e-)',
    ),
  /** Employee files: `<FILES_DIR>/<employeeId>/<path>`. Default `<DATA_DIR>/files`. */
  FILES_DIR: optStr,
  /** Days a file under an employee's `/tmp` lives after its last change, unless a write asked otherwise (fs.write expiresIn). */
  FILES_TMP_TTL_DAYS: numOr(7).refine((v) => v > 0, 'must be more than 0'),
  /** Minutes between sweeps that delete expired files under `/tmp` (one instance sweeps at a time). */
  FILES_TMP_SWEEP_MINUTES: numOr(10).refine((v) => v >= 1, 'must be at least 1'),
  /**
   * The named Docker volume mounted at FILES_DIR (compose: `mp-files`). With it, code.run sandboxes mount
   * each employee's directory of it (volume subpaths, Docker Engine 26+) instead of copying files.
   */
  FILES_VOLUME: optStr.refine(
    (v) => v === undefined || /^mp-[A-Za-z0-9_.-]+$/.test(v),
    'must be a volume name starting with mp-',
  ),
  /** code.run: Python and Node in a sandbox container per employee. Needs DOCKER_ENABLED. */
  SANDBOX_ENABLED: bool(true),
  /** Code mode: tool calls one code.run cell may make from its code. */
  CODE_MAX_TOOL_CALLS: z.coerce.number().int().min(0).default(200),
  /** Code mode: tool calls from code.run cells per run, all cells together. */
  CODE_MAX_TOOL_CALLS_PER_RUN: z.coerce.number().int().min(0).default(1000),
  /** The longest timeout a code.run cell may ask for, in seconds (the default stays 30 s). */
  CODE_MAX_TIMEOUT_S: z.coerce.number().int().min(1).default(900),
  /** The sandbox image (docker/sandbox/Dockerfile). */
  SANDBOX_IMAGE: optStr.transform((v) => v ?? 'ghcr.io/nemanjan00/meatless-proxy-sandbox:latest'),
  /** The desktop sidecar of `env.up { desktop: true }` (docker/desktop/Dockerfile): Xvfb, x11vnc and websockify. */
  DESKTOP_IMAGE: optStr.transform((v) => v ?? 'ghcr.io/nemanjan00/meatless-proxy-desktop:latest'),
  /**
   * Page thumbnails of artifacts and apps (docs/spec.md "Page thumbnails"): headless Chromium in a short-lived
   * container with no network (docker/screenshot/Dockerfile). Needs DOCKER_ENABLED; Settings → Features turns it off.
   */
  SCREENSHOT_IMAGE: optStr.transform((v) => v ?? 'ghcr.io/nemanjan00/meatless-proxy-screenshot:latest'),
  /** Thumbnail captures at a time, per instance. */
  SCREENSHOT_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  /**
   * Hosts environments and code.run sandboxes may reach through the egress proxy when neither the employee's
   * network setting nor the session's project names any, comma-separated (e.g. `pypi.org,files.pythonhosted.org`).
   * Default: none, so no network.
   */
  DEFAULT_EGRESS: optStr.transform((v) =>
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  ),
  /**
   * The network of an employee with no network setting of its own: `direct` (a real network, no proxy or
   * allowlist; needs DOCKER_DIRECT_NETWORK), `project` (the project's allowlist through the logging egress
   * proxy, else DEFAULT_EGRESS) or `none`. Default `direct`: work installs its dependencies and runs its tests.
   */
  DEFAULT_NETWORK: z.enum(['direct', 'project', 'none']).default('direct'),
  /**
   * Whether an employee's `direct` network setting gives its sandbox and environments a real network with
   * no proxy (a bridge of its own, out through the host's NAT). `false` turns every direct setting into no
   * network. Default true.
   */
  DOCKER_DIRECT_NETWORK: bool(true),
  /**
   * Environment profiles env.up offers by name, as JSON `[{ name, image, description }]` (or a file):
   * they replace the built-in catalog (nemanjan00/dev). Unset: the built-in one.
   */
  ENV_PROFILES: jsonOrFile('ENV_PROFILES').pipe(
    z.array(z.object({ name: z.string().min(1), image: z.string().min(1), description: z.string().min(1) })).optional(),
  ),
  /** The profile env.up uses when nothing else decides (see ENV_PROFILES). Default `default`. */
  ENV_DEFAULT_PROFILE: optStr,
  /**
   * Minutes an environment may go unused (no env.exec, no run in progress, nobody viewing its preview or
   * desktop) before the harness stops it. 0 turns it off. Default 120.
   */
  ENV_IDLE_STOP_MINUTES: z.coerce
    .number()
    .min(0)
    .default(120)
    .refine((v) => v === 0 || v >= 5, 'must be 0 (off) or at least 5'),
  /**
   * The most environments one employee may keep alive at once (env.up `keepAlive`: exempt from the idle stop,
   * started again after a host reboot). 0 turns keepAlive off. Default 3.
   */
  ENV_KEEP_ALIVE_MAX: z.coerce.number().int().min(0).default(3),
  /**
   * Who may open a web terminal (a shell in an environment's main container) from the Environment page:
   * `admins` (default), `requesters` (also the person the session's work is for), or `off`. A shell can read
   * the secrets set in the environment (they are its environment variables), which is why it's admins only
   * unless said otherwise.
   */
  ENV_TERMINAL: z.enum(['admins', 'requesters', 'off']).default('admins'),
  /** Minutes a web terminal may go without input before it's closed. Default 15. */
  ENV_TERMINAL_IDLE_MINUTES: z.coerce.number().positive().default(15),
  /** The most web terminals open to one environment at once. Default 2. */
  ENV_TERMINAL_MAX_SESSIONS: z.coerce.number().int().min(1).default(2),
  /** The sandbox user, `uid:gid`: the same as the app's, so both can write the files volume. */
  SANDBOX_USER: optStr.transform((v) => v ?? '1000:1000').refine((v) => /^\d+:\d+$/.test(v), 'must be uid:gid'),
  SANDBOX_CPUS: z.coerce.number().positive().default(1),
  SANDBOX_MEMORY_MB: z.coerce.number().int().min(64).default(1024),
  SANDBOX_PIDS: z.coerce.number().int().min(16).default(256),
  /** Minutes a kernel (and then the container) may sit idle before it is stopped. */
  SANDBOX_IDLE_MINUTES: z.coerce.number().positive().default(15),
  MCP_SERVERS: jsonOrFile('MCP_SERVERS').pipe(z.array(mcpServerSchema).optional()),
  LOG_LEVEL: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? 'info' : v.toLowerCase()))
    .pipe(z.enum(['debug', 'info', 'warn', 'error'])),
  MP_BOOTSTRAP: bool(true),
  /** Seed the harness's built-in company skills at start (docs/spec.md#built-in-skills). */
  MP_BUILTIN_SKILLS: bool(true),
  MP_WEB_DIST: optStr,
  PRICING: jsonOrFile('PRICING').pipe(z.record(z.string(), priceSchema).optional()),
  /** Runs executed at once in this process. */
  RUN_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(4),
  /** Attempts per run job (retries for unavailable providers). */
  RUN_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
  /** Base backoff between run job attempts, doubled each time. */
  RUN_BACKOFF_MS: z.coerce.number().int().min(0).default(2000),
  /** Model calls per run before it pauses. */
  MAX_STEPS: z.coerce.number().int().min(1).default(150),
  // ── Runaway protection defaults (src/limits.ts). Settings → Limits overrides them per deployment, employee or requester. ──
  /** How deep forks may go. */
  LIMIT_MAX_DEPTH: numOr(5),
  /** Children per loop. */
  LIMIT_MAX_FAN_OUT: numOr(20),
  /** Runs of one employee working at once; more wait in the queue. */
  LIMIT_MAX_CONCURRENT_RUNS: numOr(8),
  /** Minutes of work per run before it pauses (0 = no limit). */
  LIMIT_RUN_WALL_MINUTES: numOr(60),
  /** Tokens per employee per UTC day before its new work pauses (0 = no limit). */
  LIMIT_EMPLOYEE_DAILY_TOKENS: numOr(5_000_000),
  /** USD per employee per UTC day (unset = no cost budget; it counts only models with a price). */
  LIMIT_EMPLOYEE_DAILY_COST_USD: optNum,
  /** Tokens per UTC day for the whole deployment (unset = none). */
  LIMIT_DEPLOYMENT_DAILY_TOKENS: optNum,
  /** USD per UTC day for the whole deployment (unset = none). */
  LIMIT_DEPLOYMENT_DAILY_COST_USD: optNum,
  /** Messages between employees in a thread without a person before deliveries pause. */
  LIMIT_MAX_AI_STREAK: numOr(20),
  /** Percent of a daily or monthly budget at which #alerts gets a warning (0 = no warnings). */
  BUDGET_WARN_PERCENT: numOr(80).refine((v) => v <= 100, 'must be at most 100'),
  /** max_tokens per model call (leave room for reasoning). */
  MAX_TOKENS: z.coerce.number().int().min(1).optional(),
  /** The context window of MODEL, in tokens. Default: known from the model's name (`contextWindowOf`), else 128k. */
  MODEL_CONTEXT_TOKENS: z.coerce.number().int().min(1000).optional(),
  /** Percent of the context window at which a run compacts its context by itself before the next model call (0 = never). */
  CONTEXT_COMPACT_AT: z.coerce.number().min(0).max(99).default(85),
  /**
   * Percent of the context window at which a run is asked, in its next turn, to free space (collapse finished work
   * or compact with its own summary) before automatic compaction (0 = never; only below CONTEXT_COMPACT_AT).
   */
  CONTEXT_NEAR_AT: z.coerce.number().min(0).max(99).default(80),
  /**
   * Percent of the context window that finished earlier requests must take, when a new run starts, for the model to
   * be told it can collapse each of them whole and keep only what the new work needs (0 = never).
   */
  CONTEXT_BOUNDARY_AT: z.coerce.number().min(0).max(99).default(30),
  /**
   * Percents of the context window at which the model gets a note naming the biggest finished parts it could free,
   * comma-separated (`off` or `0` = no notes).
   */
  CONTEXT_NOTES: optStr.transform((v, ctx) => {
    const t = (v ?? '70').trim().toLowerCase()
    if (t === 'off' || t === '0') return []
    const ns = t.split(',').map((x) => Number(x.trim()))
    if (ns.some((n) => !Number.isFinite(n) || n <= 0 || n >= 100)) {
      ctx.addIssue({ code: 'custom', message: 'must be percents between 0 and 100, comma-separated, or off' })
      return z.NEVER
    }
    return ns
  }),
  /** Share of the context window an automatic compaction keeps verbatim (the latest entries); 0 summarises everything. */
  CONTEXT_COMPACT_KEEP: numOr(0.15).refine((v) => v < 1, 'must be below 1'),
  /** Tool results longer than this many characters are stored in full and kept in the history as a preview (0 = never). */
  TOOL_RESULT_MAX_CHARS: z.coerce.number().int().min(0).default(20_000),
  /**
   * How long one tool call (direct or from code) may take before it ends with a "timed out" error, in seconds, unless
   * the tool declares its own limit (code.run, env.exec, env.up, git.checkout…). 0: no default limit.
   */
  TOOL_TIMEOUT_S: z.coerce.number().min(0).default(120),
  /**
   * Tools on demand: sessions are offered their everyday tools and load the rest with tools.find and tools.load
   * (or by calling one), and the employee prompt lists what can be loaded. false offers every tool, every call.
   */
  TOOLS_ON_DEMAND: bool(true),
  /**
   * Whether the model can see images (image.view): `auto` (default: what the provider's model list says,
   * else known vision model names), `true` or `false`.
   */
  /**
   * Prompt cache breakpoints on requests (`cache_control` at the end of a run's starting history, of the previous step's prompt and on the newest message):
   * `auto` (default: on for Claude models), `on` or `off`. Providers that don't take the field may refuse it.
   */
  MODEL_CACHE_MARKERS: z
    .string()
    .optional()
    .transform((v) => {
      const s = (v ?? '').trim().toLowerCase()
      if (s === '' || s === 'auto') return 'auto' as const
      if (['1', 'true', 'yes', 'on'].includes(s)) return 'on' as const
      if (['0', 'false', 'no', 'off'].includes(s)) return 'off' as const
      return s
    })
    .pipe(z.enum(['auto', 'on', 'off'])),
  MODEL_VISION: z
    .string()
    .optional()
    .transform((v) => {
      const s = (v ?? '').trim().toLowerCase()
      if (s === '' || s === 'auto') return 'auto' as const
      if (['1', 'true', 'yes', 'on'].includes(s)) return 'on' as const
      if (['0', 'false', 'no', 'off'].includes(s)) return 'off' as const
      return s
    })
    .pipe(z.enum(['auto', 'on', 'off'])),
  /** Images for the model are downscaled to this many pixels on the longest side (PNG; other types pass through). */
  MODEL_IMAGE_MAX_SIDE: z.coerce.number().int().min(64).default(1568),
  /** Images larger than this (after downscaling) aren't sent to the model. */
  MODEL_IMAGE_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(5 * 1024 * 1024),
  /**
   * Saved image descriptions (one model call per image, reused everywhere): `view` (default) describes an
   * image on its first image.view, `upload` in the background when a message with images is posted,
   * `off` never. Needs a model that can see images (MODEL_VISION).
   */
  IMAGE_DESCRIBE: z
    .string()
    .optional()
    .transform((v) => (v ?? '').trim().toLowerCase() || 'view')
    .pipe(z.enum(['view', 'upload', 'off'])),
  /**
   * Reactions on an employee's own message that are feedback (src/feedback), over the defaults (+1/👍 positive,
   * -1/👎 negative, memo/📝 note): `name=positive|negative|note|off` pairs, comma-separated, e.g. `heart=positive,memo=off`.
   */
  FEEDBACK_REACTIONS: z
    .string()
    .optional()
    .transform((v, ctx) => {
      try {
        return parseFeedbackReactions(v)
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: errorMessage(err) })
        return z.NEVER
      }
    }),
  /** The model for describe calls, on the same provider. Default: MODEL. */
  IMAGE_DESCRIBE_MODEL: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined),
  /** The model for web.fetch summaries, on the same provider. Default: MODEL. */
  WEB_SUMMARY_MODEL: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined),
  /**
   * Scheduled tasks and follow-ups made without a name: `model` names them with one short call (a few words
   * for lists), `off` takes the start of the instruction. A failed or slow call also falls back to that.
   */
  TASK_NAMES: z
    .string()
    .optional()
    .transform((v) => (v ?? '').trim().toLowerCase() || 'model')
    .pipe(z.enum(['model', 'off'])),
  /** The model that names scheduled tasks, on the same provider. Default: ROUTER_MODEL, else MODEL. */
  TASK_NAME_MODEL: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined),
  /**
   * The model of scheduled tasks that don't pin one, on the same provider: a simple recurring job (a digest, a
   * check) often does as well on a cheaper model. `router` means ROUTER_MODEL. Default: the usual model.
   */
  TASK_DEFAULT_MODEL: optStr,
  /**
   * A scheduled task that keeps one session compacts it before a run whose history (after the prompt, tools not
   * counted) is over this many tokens (estimated), so every model call of the run doesn't re-read every earlier run
   * (0 = never).
   */
  TASK_COMPACT_TOKENS: z.coerce.number().int().min(0).default(50_000),
  /** Chat attachments: bytes per image (PNG, JPEG, GIF, WebP). */
  CHAT_ATTACHMENT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(10 * 1024 * 1024),
  /** Chat attachments per message. */
  CHAT_ATTACHMENTS_PER_MESSAGE: z.coerce.number().int().min(1).max(50).default(10),
  /**
   * Housekeeping (src/housekeeping): dreaming reviews each employee's memories (default nightly at 03:00) and
   * the review looks at how each employee's work went (default Mondays at 04:00). Cron expressions, read in
   * HOUSEKEEPING_TIMEZONE (default: the company's time zone, else UTC). `off` (or the _ENABLED switch) turns one off;
   * admins can still run it now from the employee page.
   */
  DREAMING_ENABLED: bool(true),
  DREAMING_CRON: optStr.transform((v) => v ?? '0 3 * * *'),
  /** The model of dreaming's review calls, on the same provider. Default: TASK_NAME_MODEL, else ROUTER_MODEL, else MODEL. */
  DREAMING_MODEL: optStr,
  /** Memories one dreaming run reviews at most (the rest wait for the next run). */
  DREAMING_MAX_MEMORIES: z.coerce.number().int().min(1).default(400),
  /** Tokens one dreaming run spends at most (prompt + completion, over all its calls). */
  DREAMING_MAX_TOKENS: z.coerce.number().int().min(1000).default(150_000),
  /** Memories per review call. */
  DREAMING_BATCH_SIZE: z.coerce.number().int().min(2).max(200).default(40),
  /**
   * What dreaming changes on its own: `everything` applies every finding with a concrete edit, with no exceptions
   * (nothing is proposed); `all` (default) applies every finding with a concrete edit, reversibly,
   * except on memories a person corrected or confirmed and low-confidence calls; `safe` only sure duplicates and
   * superseded facts (and a scheduled task's older value); `none` proposes everything. Admins override it per
   * employee (and for shared memories) on the Housekeeping section.
   */
  DREAMING_APPLY: z
    .string()
    .optional()
    .transform((v) => (v ?? '').trim().toLowerCase() || 'all')
    .pipe(z.enum(['everything', 'all', 'safe', 'none'])),
  /** Caps of the shared memories' own dreaming run (memories with no employee). Default: the per-employee caps. */
  DREAMING_SHARED_MAX_MEMORIES: z.coerce.number().int().min(1).optional(),
  DREAMING_SHARED_MAX_TOKENS: z.coerce.number().int().min(1000).optional(),
  REVIEW_ENABLED: bool(true),
  REVIEW_CRON: optStr.transform((v) => v ?? '0 4 * * 1'),
  /** `model` adds a short model-written summary to each review report (DREAMING_MODEL); `off` keeps it to the signals. */
  REVIEW_SUMMARY: z
    .string()
    .optional()
    .transform((v) => (v ?? '').trim().toLowerCase() || 'off')
    .pipe(z.enum(['model', 'off'])),
  /** The model that drafts skills from what the review found. Default: the deployment's main model, since people read and rely on its text. */
  REVIEW_LEARN_MODEL: optStr,
  /** The review's struggle report counts a first reply after this many minutes as slow. */
  REVIEW_SLOW_REPLY_MINUTES: z.coerce.number().min(1).default(15),
  HOUSEKEEPING_TIMEZONE: optStr,
  /** How often the housekeeping tick looks for due runs. */
  HOUSEKEEPING_TICK_MINUTES: z.coerce.number().min(0.01).default(10),
  /** Alerts in #alerts (src/alerts.ts). */
  ALERTS_ENABLED: bool(true),
  ALERT_PAUSED_MINUTES: z.coerce.number().min(0).default(30),
  ALERT_UNAVAILABLE_COUNT: z.coerce.number().int().min(1).default(3),
  ALERT_UNAVAILABLE_MINUTES: z.coerce.number().min(0.01).default(10),
  /**
   * The error-rate alert: when errors logged plus runs failed over ALERT_ERROR_MINUTES reach ALERT_ERROR_COUNT,
   * one alert in #alerts (and in ALERT_ERROR_SLACK_CHANNEL, a Slack channel id, through the alerts employee's
   * Slack app, when set), then none for ALERT_ERROR_COOLDOWN_MINUTES. 0 turns it off.
   */
  ALERT_ERROR_COUNT: z.coerce.number().int().min(0).default(25),
  ALERT_ERROR_MINUTES: z.coerce.number().min(0.1).default(5),
  ALERT_ERROR_COOLDOWN_MINUTES: z.coerce.number().min(1).default(60),
  ALERT_ERROR_SLACK_CHANNEL: optStr,
  /**
   * The deep health check (`GET /api/health/deep`) a deploy guard polls: unhealthy over HEALTH_MAX_ERRORS errors
   * logged in HEALTH_WINDOW_MINUTES, or when over HEALTH_MAX_RUN_FAILURE_RATE of the runs that finished failed
   * (once HEALTH_MIN_RUNS finished).
   */
  /** The commit the image was built from (the Dockerfile sets it), shown by /api/health/deep. */
  GIT_SHA: optStr,
  HEALTH_WINDOW_MINUTES: z.coerce.number().min(0.1).default(5),
  HEALTH_MAX_ERRORS: z.coerce.number().int().min(0).default(50),
  HEALTH_MAX_RUN_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0.5),
  HEALTH_MIN_RUNS: z.coerce.number().int().min(1).default(4),
  /**
   * Feature flags that start off (Settings → Features overrides them at runtime), comma-separated, e.g.
   * `assistant,integrations.telegram`. Every flag is on by default.
   */
  FEATURES_OFF: optStr.transform((v) =>
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  ),
  /** First-party integrations to enable (src/integrations): comma-separated, or `none`. Default all. */
  INTEGRATIONS: optStr.transform((v) => {
    if (v === undefined) return ['slack', 'linear', 'gitlab', 'github', 'telegram', 'whatsapp']
    if (v === 'none') return []
    return v
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
  }),
  /** Self-hosted GitLab's URL; a `GITLAB_BASE_URL` secret overrides it per employee. Default https://gitlab.com. */
  GITLAB_BASE_URL: url(['http:', 'https:']),
  /** GitHub Enterprise Server's URL; a `GITHUB_BASE_URL` secret overrides it per employee. Default https://github.com. */
  GITHUB_BASE_URL: url(['http:', 'https:']),
  /**
   * Public skill sources (docs/spec.md "Public skill sources"): GitHub `owner/repo[@ref][/path]`, comma-separated.
   * The default list until an admin changes it in Skills → Browse; `none` for none.
   */
  SKILL_SOURCES: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return ['anthropics/skills']
      if (v.trim() === 'none') return []
      return v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    }),
  /** A GitHub token for reading public skill sources with a higher rate limit (a global `GITHUB_TOKEN` secret also works). */
  GITHUB_TOKEN: optStr,
  /** A self-hosted Telegram Bot API server (telegram-bot-api) to use instead of https://api.telegram.org. */
  TELEGRAM_API_URL: url(['http:', 'https:']),
  /** Webhook requests per minute per client address. */
  WEBHOOK_RATE_LIMIT: z.coerce.number().int().min(1).default(300),
  // ── Sign-in (src/auth) ──
  /** The public URL people open, e.g. `https://mp.example.com`: sign-in links, the CSRF origin check, cookies. */
  PUBLIC_URL: url(['http:', 'https:']),
  /** `Secure` on the session cookie: `auto` (when served over https), `true` or `false`. */
  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? 'auto' : v.toLowerCase()))
    .pipe(z.enum(['auto', 'true', 'false'])),
  /**
   * The reverse proxies in front of the server (src/http/client-address.ts): `true` (one hop, e.g. a single Traefik),
   * a number of hops, or CIDRs to skip from the right of `x-forwarded-for`. Also trusts `x-forwarded-proto` and `-host`.
   */
  TRUST_PROXY: z.union([z.boolean(), z.string()]).optional(),
  /** `x-real-ip`: take the client's address from the trusted proxy's `X-Real-IP` instead of `X-Forwarded-For`. */
  TRUST_PROXY_HEADER: optStr,
  /** Email of the admin contact the first start creates. */
  ADMIN_EMAIL: optStr,
  /** Optional OIDC sign-in: all four, or none. */
  OIDC_ISSUER: url(['http:', 'https:']),
  OIDC_CLIENT_ID: optStr,
  OIDC_CLIENT_SECRET: optStr,
  OIDC_REDIRECT_URL: url(['http:', 'https:']),
  /**
   * Optional, with the four above: only accounts of these Google Workspace domains (the id_token's `hd`) sign in.
   * One domain or several, comma-separated (a company with more than one Workspace domain).
   */
  OIDC_HOSTED_DOMAIN: optStr
    .refine(
      (v) =>
        v === undefined ||
        v.split(',').every((d) => /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(d.trim())),
      'must be a bare domain, e.g. example.com, or several separated by commas (no scheme, @ or path)',
    )
    .transform((v) => (v === undefined ? v : [...new Set(hostedDomains(v))].join(','))),
  /**
   * Optional "Sign in with Slack" (OpenID Connect): a Slack app's client id and secret, and the workspace's team id
   * (`T…`, or `E…` for an Enterprise Grid org). All three, or none; needs PUBLIC_URL (the redirect URL is
   * `<PUBLIC_URL>/auth/slack/callback`). People sign in as the contact with their Slack user id, else their email;
   * people without an access sign in as guests (docs/spec.md "Guests").
   */
  SLACK_SIGNIN_CLIENT_ID: optStr,
  SLACK_SIGNIN_CLIENT_SECRET: optStr,
  SLACK_SIGNIN_TEAM_ID: optStr.refine(
    (v) => v === undefined || /^[TE][A-Z0-9]{2,}$/.test(v),
    'must be a Slack team id, e.g. T0TEST0001',
  ),
  /** Slack's OpenID issuer (default https://slack.com): only for testing against a stand-in. */
  SLACK_SIGNIN_ISSUER: url(['http:', 'https:']),
  // ── Web Push (src/push) ──
  /**
   * The VAPID key pair push notifications are signed with (base64url, as `web-push generate-vapid-keys` prints them):
   * both, or neither. Without them the first start generates a pair and keeps it as the global secrets
   * `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Changing the pair drops every device's subscription.
   */
  VAPID_PUBLIC_KEY: optStr,
  VAPID_PRIVATE_KEY: optStr,
  /** Who push services contact about our pushes: a `mailto:` or `https:` URL. Default: `mailto:` ADMIN_EMAIL, else PUBLIC_URL. */
  VAPID_SUBJECT: optStr.refine(
    (v) => v === undefined || /^(mailto:.+@.+|https:\/\/.+)$/.test(v),
    'must be a mailto: or https: URL, e.g. mailto:ops@example.com',
  ),
  /** A bearer token that may read `/metrics` (besides admins). */
  METRICS_TOKEN: optStr.refine((v) => v === undefined || v.length >= 16, 'must be at least 16 characters'),
  /** Domain of live previews (`<env>-<port>.<PREVIEW_DOMAIN>`): the only origins the UI may frame. */
  PREVIEW_DOMAIN: optStr.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), 'must be a domain name'),
  /**
   * The public address of the live preview listener when it's reached through a tunnel or proxy of its own (e.g. a
   * second ngrok tunnel to PREVIEW_PORT): preview links use it. Must be a different host from PUBLIC_URL.
   */
  PREVIEW_PUBLIC_URL: optStr.refine(
    (v) => v === undefined || /^https?:\/\/[^/]+\/?$/.test(v),
    'must be an origin, e.g. https://previews.example.com',
  ),
  /** The live preview listener's port (src/previews). Without PREVIEW_DOMAIN it is also the previews' origin. */
  PREVIEW_PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  /**
   * Public shares of a port (env.share with audience `public`): a link that opens the app without signing in. Off by
   * default; when on, each public share still needs an admin's approval (admins' own are approved).
   */
  PREVIEW_PUBLIC_SHARES: bool(false),
  /**
   * Artifacts (src/artifacts): public links, which open without signing in (anyone with the link views it; its secret
   * is 192 random bits). Off by default: the master switch. With it on, whoever may share an artifact makes its link.
   */
  ARTIFACTS_PUBLIC_LINKS: bool(false),
  /** Stricter deployments: a public link needs an admin's approval (admins' own don't). Default off. */
  ARTIFACTS_PUBLIC_APPROVAL: bool(false),
  /**
   * The tldraw license key for whiteboard artifacts (tldraw.dev). Without one, tldraw runs on http and localhost but
   * hides the board after a few seconds on an https origin (its licence check), so production needs it; the key must
   * cover the artifact origin's domain.
   */
  TLDRAW_LICENSE_KEY: optStr,
  /**
   * Apps (src/apps, docs/spec.md "Apps"): their domain, each app at `<name>.<APPS_DOMAIN>` (wildcard DNS and a wildcard
   * certificate, pointed at the preview listener). Without it apps still run, but have no address.
   */
  APPS_DOMAIN: optStr.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), 'must be a domain name'),
  /** The most apps running at once: starting one more puts the least recently used to sleep (never an always-on one). */
  APPS_MAX_RUNNING: z.coerce.number().int().min(1).max(1000).default(10),
  /** A new app's memory limit (MiB) and its minutes without requests before it sleeps. */
  APPS_MEMORY_MB: z.coerce.number().int().min(64).max(16_384).default(512),
  APPS_IDLE_MINUTES: z.coerce.number().int().min(1).max(10_080).default(30),
  /** The image an app runs when it names no image, profile or Dockerfile. */
  APPS_DEFAULT_IMAGE: z.string().min(1).default('node:22'),
  /** Apps open to anyone, without signing in. Off by default; with it on, an admin still approves each. */
  APPS_PUBLIC: bool(false),
  /**
   * Origins an artifact page may load scripts, styles, fonts and images from (comma-separated, e.g.
   * `https://cdn.jsdelivr.net,https://cdnjs.cloudflare.com`). Default none: artifacts carry their own files, and they
   * never reach the network (no fetch, no WebSocket) whatever this says.
   */
  ARTIFACT_CDNS: optStr.transform((v, ctx) => {
    const out: string[] = []
    for (const raw of (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)) {
      let u: URL
      try {
        u = new URL(raw)
      } catch {
        ctx.addIssue({ code: 'custom', message: `${raw} is not an origin, e.g. https://cdn.jsdelivr.net` })
        return z.NEVER
      }
      if (u.protocol !== 'https:' || u.pathname.replace(/\/$/, '') !== '' || u.search || u.hash || u.username) {
        ctx.addIssue({ code: 'custom', message: `${raw} must be an https origin, e.g. https://cdn.jsdelivr.net` })
        return z.NEVER
      }
      out.push(u.origin)
    }
    return out
  }),
  /** The most an artifact version may hold, all files together (bytes). Default 25 MB; one file at most 10 MB. */
  ARTIFACT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(25 * 1024 * 1024),
  /**
   * The container the harness runs in (id or name), so it can join environments' preview networks.
   * Default: this host name when running in Docker (`/.dockerenv`), else none.
   */
  SELF_CONTAINER: optStr,
})

export type RawConfig = z.infer<typeof configSchema>

export interface Config
  extends Omit<
    RawConfig,
    'GIT_CACHE_DIR' | 'WORKTREES_DIR' | 'LOCAL_REPOS_DIR' | 'MCP_SERVERS' | 'FILES_DIR' | 'TRUST_PROXY' | 'TRUST_PROXY_HEADER'
  > {
  /** The trusted reverse proxies, or false. */
  TRUST_PROXY: TrustProxy
  GIT_CACHE_DIR: string
  WORKTREES_DIR: string
  LOCAL_REPOS_DIR: string
  FILES_DIR: string
  MCP_SERVERS: McpServerEntry[]
}

/** Variables whose values must never be printed. */
export const SECRET_VARS = [
  'OPENAI_API_KEY',
  'SECRETS_KEY',
  'DATABASE_URL',
  'REDIS_URL',
  'OIDC_CLIENT_SECRET',
  'SLACK_SIGNIN_CLIENT_SECRET',
  'METRICS_TOKEN',
] as const

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

/** Parses and validates configuration. Throws `ConfigError` listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const res = configSchema.safeParse(env)
  if (!res.success) {
    throw new ConfigError(res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`))
  }
  const c = res.data
  const issues: string[] = []
  if (c.OPENAI_API_KEY && !c.OPENAI_BASE_URL) issues.push('OPENAI_BASE_URL: required when OPENAI_API_KEY is set')
  if (c.OPENAI_BASE_URL && !c.MODEL) issues.push('MODEL: required when OPENAI_BASE_URL is set')
  if (c.DATABASE_URL && !c.SECRETS_KEY) issues.push('SECRETS_KEY: required with DATABASE_URL (it encrypts stored secrets)')
  for (const name of ['DREAMING_CRON', 'REVIEW_CRON'] as const)
    try {
      checkSchedule({ cron: c[name], ...(c.HOUSEKEEPING_TIMEZONE ? { timezone: c.HOUSEKEEPING_TIMEZONE } : {}) })
    } catch (e) {
      issues.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  const names = new Set<string>()
  for (const s of c.MCP_SERVERS ?? []) {
    if (names.has(s.name)) issues.push(`MCP_SERVERS: duplicate server name ${s.name}`)
    names.add(s.name)
    if (s.transport === 'stdio' && !s.command) issues.push(`MCP_SERVERS: ${s.name} (stdio) needs a command`)
    if (s.transport === 'http' && !s.url) issues.push(`MCP_SERVERS: ${s.name} (http) needs a url`)
  }
  const oidc = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URL'] as const
  if (oidc.some((k) => c[k]) && !oidc.every((k) => c[k]))
    issues.push(`OIDC: set all of ${oidc.join(', ')}, or none (missing ${oidc.filter((k) => !c[k]).join(', ')})`)
  if (c.OIDC_HOSTED_DOMAIN && !oidc.every((k) => c[k])) issues.push(`OIDC_HOSTED_DOMAIN: needs ${oidc.join(', ')}`)
  const slack = ['SLACK_SIGNIN_CLIENT_ID', 'SLACK_SIGNIN_CLIENT_SECRET', 'SLACK_SIGNIN_TEAM_ID'] as const
  if (slack.some((k) => c[k]) && !slack.every((k) => c[k]))
    issues.push(`Sign in with Slack: set all of ${slack.join(', ')}, or none (missing ${slack.filter((k) => !c[k]).join(', ')})`)
  if (slack.every((k) => c[k]) && !c.PUBLIC_URL)
    issues.push('Sign in with Slack: needs PUBLIC_URL (its redirect URL is <PUBLIC_URL>/auth/slack/callback)')
  if (!!c.VAPID_PUBLIC_KEY !== !!c.VAPID_PRIVATE_KEY)
    issues.push('VAPID: set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, or neither')
  const badEgress = c.DEFAULT_EGRESS.filter((e) => !parseEgressEntry(e))
  if (badEgress.length) issues.push(`DEFAULT_EGRESS: not hostname globs: ${badEgress.join(', ')}`)
  if (c.PREVIEW_PUBLIC_URL && c.PUBLIC_URL && new URL(c.PREVIEW_PUBLIC_URL).hostname === new URL(c.PUBLIC_URL).hostname)
    issues.push('PREVIEW_PUBLIC_URL: must be a different host from PUBLIC_URL (previews need their own origin)')
  if (c.PREVIEW_PORT !== 0 && c.PREVIEW_PORT === c.PORT)
    issues.push('PREVIEW_PORT: must differ from PORT (previews need their own origin)')
  let trustProxy: TrustProxy = false
  try {
    trustProxy = parseTrustProxy(c.TRUST_PROXY, c.TRUST_PROXY_HEADER)
  } catch (e) {
    issues.push(errorMessage(e))
  }
  if (issues.length) throw new ConfigError(issues)
  const { TRUST_PROXY_HEADER: _header, ...rest } = c
  return {
    ...rest,
    TRUST_PROXY: trustProxy,
    GIT_CACHE_DIR: resolve(c.GIT_CACHE_DIR ?? `${c.DATA_DIR}/git`),
    WORKTREES_DIR: resolve(c.WORKTREES_DIR ?? `${c.DATA_DIR}/worktrees`),
    LOCAL_REPOS_DIR: resolve(c.LOCAL_REPOS_DIR ?? `${c.DATA_DIR}/repos`),
    FILES_DIR: resolve(c.FILES_DIR ?? `${c.DATA_DIR}/files`),
    MCP_SERVERS: c.MCP_SERVERS ?? [],
  }
}

/**
 * The context window of a model: `MODEL_CONTEXT_TOKENS` for the deployment's MODEL (or for every model when
 * MODEL is unset), else what `contextWindowOf` knows from the name.
 */
export function contextWindowFor(c: Pick<Config, 'MODEL' | 'MODEL_CONTEXT_TOKENS'>): (model: string) => number {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
  return (model) =>
    c.MODEL_CONTEXT_TOKENS && (!c.MODEL || same(model, c.MODEL)) ? c.MODEL_CONTEXT_TOKENS : contextWindowOf(model)
}

/** The model of scheduled tasks that don't pin one (`TASK_DEFAULT_MODEL`; `router` is ROUTER_MODEL), or undefined. */
export function taskDefaultModel(c: Pick<Config, 'TASK_DEFAULT_MODEL' | 'ROUTER_MODEL'>): string | undefined {
  const v = c.TASK_DEFAULT_MODEL?.trim()
  if (!v) return undefined
  return v.toLowerCase() === 'router' ? c.ROUTER_MODEL : v
}

/** A summary of the configuration that is safe to log: secret values are replaced by whether they are set. */
export function describeConfig(c: Config): Record<string, unknown> {
  return {
    port: c.PORT,
    host: c.HOST,
    store: c.DATABASE_URL ? `postgres (schema ${c.DATABASE_SCHEMA ?? 'public'})` : 'memory',
    queue: c.REDIS_URL ? `bullmq (prefix ${c.REDIS_PREFIX ?? 'mp'})` : 'memory',
    model: c.OPENAI_BASE_URL
      ? {
          baseUrl: c.OPENAI_BASE_URL,
          model: c.MODEL,
          ...(c.ROUTER_MODEL ? { routerModel: c.ROUTER_MODEL } : {}),
          ...(taskDefaultModel(c) ? { taskModel: taskDefaultModel(c) } : {}),
          apiKey: c.OPENAI_API_KEY ? 'set' : 'unset',
        }
      : 'none',
    secretsKey: c.SECRETS_KEY ? 'set' : 'ephemeral',
    dataDir: c.DATA_DIR,
    docker: c.DOCKER_ENABLED ? { namePrefix: c.DOCKER_NAME_PREFIX } : false,
    defaultEgress: c.DEFAULT_EGRESS.length ? c.DEFAULT_EGRESS : 'none',
    directNetwork: c.DOCKER_DIRECT_NETWORK,
    files: { dir: c.FILES_DIR, volume: c.FILES_VOLUME ?? null, tmpTtlDays: c.FILES_TMP_TTL_DAYS },
    vision: c.MODEL_VISION,
    cacheMarkers: cacheMarkersOn(c),
    context: {
      window: c.MODEL_CONTEXT_TOKENS ?? (c.MODEL ? contextWindowOf(c.MODEL) : null),
      compactAt: c.CONTEXT_COMPACT_AT || 'off',
      taskCompactTokens: c.TASK_COMPACT_TOKENS || 'off',
      nearAt: c.CONTEXT_NEAR_AT || 'off',
      notes: c.CONTEXT_NOTES.length ? c.CONTEXT_NOTES : 'off',
      compactKeep: c.CONTEXT_COMPACT_KEEP,
      boundaryAt: c.CONTEXT_BOUNDARY_AT || 'off',
      toolResultMaxChars: c.TOOL_RESULT_MAX_CHARS || 'off',
    },
    toolsOnDemand: c.TOOLS_ON_DEMAND,
    imageDescriptions: c.IMAGE_DESCRIBE === 'off' ? 'off' : { when: c.IMAGE_DESCRIBE, model: c.IMAGE_DESCRIBE_MODEL ?? c.MODEL },
    sandbox:
      c.DOCKER_ENABLED && c.SANDBOX_ENABLED
        ? { image: c.SANDBOX_IMAGE, codeToolCalls: { perCell: c.CODE_MAX_TOOL_CALLS, perRun: c.CODE_MAX_TOOL_CALLS_PER_RUN } }
        : 'off',
    envIdleStopMinutes: c.ENV_IDLE_STOP_MINUTES || 'off',
    envKeepAliveMax: c.ENV_KEEP_ALIVE_MAX || 'off',
    envTerminal:
      c.ENV_TERMINAL === 'off'
        ? 'off'
        : { who: c.ENV_TERMINAL, idleMinutes: c.ENV_TERMINAL_IDLE_MINUTES, maxPerEnv: c.ENV_TERMINAL_MAX_SESSIONS },
    mcpServers: c.MCP_SERVERS.map((s) => s.name),
    skillSources: { defaults: c.SKILL_SOURCES, githubToken: c.GITHUB_TOKEN ? 'set' : 'unset' },
    bootstrap: c.MP_BOOTSTRAP,
    logLevel: c.LOG_LEVEL,
    publicUrl: c.PUBLIC_URL ?? null,
    trustProxy: c.TRUST_PROXY
      ? {
          ...(c.TRUST_PROXY.hops !== undefined ? { hops: c.TRUST_PROXY.hops } : { cidrs: c.TRUST_PROXY.cidrs }),
          header: c.TRUST_PROXY.header,
        }
      : false,
    oidc: c.OIDC_ISSUER
      ? {
          issuer: c.OIDC_ISSUER,
          clientId: c.OIDC_CLIENT_ID,
          hostedDomain: c.OIDC_HOSTED_DOMAIN ? hostedDomains(c.OIDC_HOSTED_DOMAIN).join(', ') : null,
        }
      : 'off',
    slackSignIn: c.SLACK_SIGNIN_CLIENT_ID ? { clientId: c.SLACK_SIGNIN_CLIENT_ID, teamId: c.SLACK_SIGNIN_TEAM_ID } : 'off',
    metricsToken: c.METRICS_TOKEN ? 'set' : 'unset',
    previews: c.PREVIEW_DOMAIN ? { domain: c.PREVIEW_DOMAIN, port: c.PREVIEW_PORT } : { port: c.PREVIEW_PORT },
    publicShares: c.PREVIEW_PUBLIC_SHARES,
    apps: { domain: c.APPS_DOMAIN ?? null, maxRunning: c.APPS_MAX_RUNNING, public: c.APPS_PUBLIC },
  }
}

/**
 * A tiny `.env` loader (no dependency): `KEY=value` lines, `#` comments,
 * optional `export `, single or double quotes. Existing variables win.
 * Returns the names it set.
 */
export function loadDotEnv(path = '.env', env: Record<string, string | undefined> = process.env): string[] {
  if (!existsSync(path)) return []
  const set: string[] = []
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1]!
    let value = m[2]!
    const q = value[0]
    if ((q === '"' || q === "'") && value.endsWith(q) && value.length >= 2) {
      value = value.slice(1, -1)
      if (q === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"')
    } else {
      const hash = value.search(/\s#/)
      if (hash >= 0) value = value.slice(0, hash).trimEnd()
    }
    if (env[key] !== undefined) continue
    env[key] = value
    set.push(key)
  }
  return set
}

/** Whether model requests carry prompt cache breakpoints (MODEL_CACHE_MARKERS; `auto`: for Claude models). */
export function cacheMarkersOn(c: Pick<Config, 'MODEL_CACHE_MARKERS' | 'MODEL'>): boolean {
  return c.MODEL_CACHE_MARKERS === 'auto' ? /claude/i.test(c.MODEL ?? '') : c.MODEL_CACHE_MARKERS === 'on'
}

/** The domains of `OIDC_HOSTED_DOMAIN` (comma-separated), trimmed and in lower case. */
export function hostedDomains(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
}
