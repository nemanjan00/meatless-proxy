import { randomBytes } from 'node:crypto'
import {
  DeniedError,
  LimitError,
  NotFoundError,
  ValidationError,
  errorMessage,
  isMpError,
  newId,
  silentLogger,
  systemClock,
  type Clock,
  type EventBus,
  type Logger,
} from '@mp/core'
import { type FileStorage, type FilesService, basename, employeePath, sha256Hex } from '@mp/files'
import type { Records } from '@mp/records'
import type { Actor, Ref } from '@mp/store'
import { type ArtifactViewer, type ViewFacts, canManageArtifact, canViewArtifact, isPublic } from './access.ts'
import { mergeCapabilities, normalizeCapabilities } from './capabilities.ts'
import { KIT_DIR } from './kit.ts'
import { ARTIFACT_RUNTIME_TOPIC, type ArtifactRuntime, type RuntimeChange, createArtifactRuntime } from './runtime.ts'
import { type BoardHub, createBoardHub } from './whiteboard/hub.ts'
import { createLiveData, type LiveQuerySource, type QueryBinding, queryRequests } from './live.ts'
import { type TemplateType, prepareTemplate, templateType } from './templates/index.ts'
import { bindDashboard, checkPanels, dashboardQueries } from './templates/panels.ts'
import { artifactMime, artifactPath, kindOfEntry } from './paths.ts'
import {
  type Artifact,
  type ArtifactCapabilities,
  type ArtifactData,
  type ArtifactFile,
  type ArtifactKind,
  type ArtifactSharing,
  type ArtifactSharingChange,
  type ArtifactSharingChangeData,
  type ArtifactVersion,
  type ArtifactVersionData,
  type SharingAction,
  artifactSchema,
  artifactSharingSchema,
  artifactVersionSchema,
} from './schema.ts'

/** The storage owner holding every artifact's files: `/<artifact id>/<version id>/<path>`. Employee ids can't collide. */
export const ARTIFACTS_OWNER = 'artifacts'

/** Bus topic published when an artifact is created, gets a version, or its sharing changes. */
export const ARTIFACT_CHANGED = 'artifact.changed'

export interface ArtifactLimits {
  /** Bytes per version, all files together. Default 25 MB. */
  maxBytes: number
  /** Bytes per file. Default 10 MB. */
  maxFileBytes: number
  /** Files per version. Default 200. */
  maxFiles: number
}

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
  maxBytes: 25 * 1024 * 1024,
  maxFileBytes: 10 * 1024 * 1024,
  maxFiles: 200,
}

/** A supporting file from the employee's filesystem: a path, placed by its name, or `{ path, as }`. */
export type SourceFile = string | { path: string; as?: string }

export interface PublishInput {
  /** The publishing employee (it owns the artifact; only it publishes new versions). */
  employeeId: string
  /** An existing artifact: publishes a new version of it. */
  id?: string
  /** Required for a new artifact; a new version keeps the old title without it. */
  title?: string
  description?: string
  /** The page, inline (`index.html`). */
  html?: string
  /** A Markdown document, inline (`index.md`), rendered to a styled page. */
  markdown?: string
  /** A file or a directory of the employee's filesystem (`/work/files/…` works too). */
  path?: string
  /** Supporting files (images, CSV, JS, CSS) from the employee's filesystem, resolved relative to the page. */
  files?: SourceFile[]
  /** The file the artifact opens at, when it isn't `index.html`, `index.md` or the one file. */
  entry?: string
  /**
   * A type the harness supplies the page for (`data`, `doc`, `sheet`, `slides`, `form`, or an alias like `dashboard`),
   * filled from `content` (or `markdown`, or the file at `path`); `html` (the default) is the employee's own page.
   */
  type?: string
  /** The type's data: Markdown, a JSON spec (object or text), CSV text or rows. */
  content?: unknown
  /** The type's options (sheet `{ columns, key, editable }`, data `{ live }`, slides `{ aspect }`, …). */
  options?: Record<string, unknown>
  /** What the page may do at run time (docs/spec.md#artifact-runtime): `{ db?, viewer?, files?, ask? }`. */
  capabilities?: unknown
  /** Who may open a new artifact besides the requester and admins: where it was asked (a channel, a Slack channel). */
  sharing?: Partial<ArtifactSharing>
  sessionId?: string
  runId?: string
  requesterId?: string
  /** The tool call publishing it: the same call retried returns the version it made. */
  callKey?: string
  actor?: Actor
}

export interface PublishResult {
  artifact: Artifact
  version: ArtifactVersion
  /** False when a retried call found the version it had made. */
  created: boolean
}

export interface ListQuery {
  ownerEmployeeId?: string
  sessionId?: string
  /** Case-insensitive match on the title and description. */
  text?: string
  limit?: number
}

/** A change to an artifact's sharing: what to add and what to take away. */
export interface SharingChange {
  add?: Partial<ArtifactSharing>
  remove?: Partial<Omit<ArtifactSharing, 'company'>> & { company?: boolean }
}

export interface Artifacts {
  readonly storage: FileStorage
  readonly limits: ArtifactLimits
  /** What pages may do at run time: their database, viewers' stores, uploads and questions. */
  readonly runtime: ArtifactRuntime
  /** Whiteboards' live boards (docs/spec.md#whiteboards). */
  readonly board: BoardHub
  /** Whether this deployment allows public links at all (`ARTIFACTS_PUBLIC_LINKS`). */
  readonly publicLinks: boolean
  /** Whether a public link needs an admin's approval (`ARTIFACTS_PUBLIC_APPROVAL`). */
  readonly publicApproval: boolean
  publish(input: PublishInput): Promise<PublishResult>
  get(id: string): Promise<Artifact | null>
  require(id: string): Promise<Artifact>
  /** Newest first. */
  list(q?: ListQuery): Promise<Artifact[]>
  /** Every version, newest first. */
  versions(id: string): Promise<ArtifactVersion[]>
  /** One version (the current one without `n`). */
  version(id: string, n?: number): Promise<ArtifactVersion>
  /** A file's bytes. `NotFoundError` when the version has no such file. */
  readFile(version: ArtifactVersion, path: string): Promise<{ bytes: Uint8Array; file: ArtifactFile }>
  /** Adds and removes people, channels and the company; every change is recorded. */
  share(id: string, change: SharingChange, by: Ref): Promise<Artifact>
  /** Replaces who it's shared with (the share dialog), recording what changed. */
  setSharing(id: string, next: ArtifactSharing, by: Ref): Promise<Artifact>
  /** Asks for a public link; an admin approves it. `DeniedError` when public links are off. */
  requestPublic(id: string, by: Ref): Promise<Artifact>
  /** Makes the public link now (a new secret), by whoever may share it. `DeniedError` when public links are off. */
  createPublic(id: string, by: Ref): Promise<Artifact>
  /** Counts a load of a public link's page (kept in memory, saved about once a minute). */
  countPublicView(id: string): void
  /** Views of the public link, the ones not saved yet included. */
  publicViews(a: Artifact): number
  /** An admin's decision: a public link (a new secret), or none. `DeniedError` when public links are off. */
  approvePublic(id: string, adminContactId: string): Promise<Artifact>
  revokePublic(id: string, by: Ref): Promise<Artifact>
  /** The sharing history, oldest first. */
  history(id: string): Promise<ArtifactSharingChange[]>
  /** Deletes the artifact, its versions and files, and its history. */
  delete(id: string, actor?: Actor): Promise<void>
  /** The artifact whose public link has this secret, when public links are on and it's approved. */
  byPublicToken(token: string): Promise<Artifact | null>
  canView(a: Artifact, viewer: ArtifactViewer, facts: ViewFacts): Promise<boolean>
  canManage(a: Artifact, viewer: ArtifactViewer): boolean
  isPublic(a: Artifact): boolean
  /** The link to the artifact in the harness's dashboard: `<PUBLIC_URL>/a/<id>` (relative without a public URL). */
  link(id: string): string
  /** The artifact's own link, alone on the artifact origin (no harness around it); the dashboard link without one. */
  url(id: string): string
  /** The public link of an artifact that has one, or null. */
  publicUrl(a: Artifact): string | null
}

export interface ArtifactsDeps {
  records: Records
  storage: FileStorage
  /** The employees' filesystems, where content to publish comes from. */
  files: FilesService
  clock?: Clock
  bus?: EventBus
  logger?: Logger
  limits?: Partial<ArtifactLimits>
  /** `ARTIFACTS_PUBLIC_LINKS`: without it no artifact can be public. Default false. */
  publicLinks?: boolean
  /** The harness's public URL, for links. */
  publicUrl?: string
  /** `ARTIFACTS_PUBLIC_APPROVAL`: public links need an admin's approval. Default false. */
  publicApproval?: boolean
  /** Links on the artifact origin (the server knows where it is): an artifact's own, and a public one. */
  originLinks?: { standalone(artifactId: string): string; public(token: string): string }
  /** A whiteboard's employee: its name and the handles people @mention it by (from the directory). */
  boardOwner?: (employeeId: string) => Promise<{ name?: string; handles: string[] }>
  /** Where live panels' queries come from (docs/spec.md#live-data). Without it, an artifact with any is refused. */
  liveQueries?: LiveQuerySource
}

interface Collected {
  path: string
  bytes: Uint8Array
}

const uniq = (xs: string[]) => [...new Set(xs)]

/** The sharing of a new artifact: where it was asked, when the publisher says. */
function initialSharing(s: Partial<ArtifactSharing> | undefined): ArtifactSharing {
  const strs = (x: unknown) => (Array.isArray(x) ? uniq(x.filter((i): i is string => typeof i === 'string' && !!i)) : [])
  const slack = strs(s?.slackChannels)
  return {
    contacts: strs(s?.contacts),
    channels: strs(s?.channels),
    company: s?.company === true,
    ...(slack.length ? { slackChannels: slack } : {}),
  }
}
const textBytes = (s: string) => new TextEncoder().encode(s)
const versionKey = (artifactId: string, n: number) => `${artifactId}:${n}`

/** Defines the artifact kinds (idempotent). */
export function defineArtifactKinds(records: Records) {
  for (const k of [artifactSchema, artifactVersionSchema, artifactSharingSchema])
    if (!records.kinds.has(k.kind)) records.kinds.define(k)
}

/**
 * Shareable artifacts (docs/spec.md#artifacts). Each version is immutable: its files are copied out of the employee's
 * filesystem into storage owned by `artifacts` (`/<artifact>/<version record>/<path>`), where no employee tool can
 * change them, with a manifest (sizes, types, sha256) on the version record.
 */
export function createArtifacts(deps: ArtifactsDeps): Artifacts {
  const { records, storage, files } = deps
  const clock = deps.clock ?? systemClock
  const log = deps.logger ?? silentLogger
  const limits: ArtifactLimits = { ...DEFAULT_ARTIFACT_LIMITS, ...deps.limits }
  const publicLinks = deps.publicLinks ?? false
  const publicApproval = deps.publicApproval ?? false
  /** Public views not saved yet, by artifact. */
  const views = new Map<string, number>()
  let viewTimer: ReturnType<typeof setTimeout> | null = null
  const saveViews = async () => {
    viewTimer = null
    const batch = [...views]
    views.clear()
    for (const [id, n] of batch) {
      const a = await records.get<ArtifactData>('artifact', id).catch(() => null)
      if (!a?.data.public?.token) continue
      await records
        .update<ArtifactData>('artifact', id, { public: { ...a.data.public, views: (a.data.public.views ?? 0) + n } })
        .catch((e) => log.debug('could not count public views', { artifactId: id, err: errorMessage(e) }))
    }
  }
  defineArtifactKinds(records)
  const board = createBoardHub({
    records,
    clock,
    logger: log,
    ...(deps.bus ? { bus: deps.bus } : {}),
    seedOf: async (a) => {
      const v = await service.version(a.id).catch(() => null)
      if (v?.data.entry !== 'board.json') return null
      const f = await service.readFile(v, 'board.json').catch(() => null)
      if (!f) return null
      const spec = JSON.parse(new TextDecoder().decode(f.bytes)) as { ops?: unknown }
      return Array.isArray(spec.ops) ? spec.ops : null
    },
    ownerOf: async (a) => (deps.boardOwner ? deps.boardOwner(a.data.ownerEmployeeId) : { handles: [] }),
    // Someone asked the employee from the board: an event for the session that published it, like a page's question.
    onAsk: (a, ask) =>
      deps.bus?.publish(ARTIFACT_RUNTIME_TOPIC, {
        artifactId: a.id,
        ownerEmployeeId: a.data.ownerEmployeeId,
        type: 'whiteboard.ask',
        by: ask.by,
        notify: true,
        payload: { text: ask.text, shapes: ask.shapes, mention: ask.mention },
      } satisfies RuntimeChange),
  })
  const live = deps.liveQueries
    ? createLiveData({ source: deps.liveQueries, clock, ...(deps.logger ? { logger: deps.logger } : {}) })
    : undefined
  const runtime = createArtifactRuntime({
    records,
    storage,
    clock,
    board,
    ...(live ? { live } : {}),
    ...(deps.bus ? { bus: deps.bus } : {}),
  })

  const base = deps.publicUrl ? deps.publicUrl.replace(/\/+$/, '') : ''
  const link = (id: string) => `${base}/a/${encodeURIComponent(id)}`

  const changed = (a: Artifact, op: string) =>
    deps.bus?.publish(ARTIFACT_CHANGED, { artifactId: a.id, ownerEmployeeId: a.data.ownerEmployeeId, op })

  // ── Collecting what to publish ───────────────────────────────────────────

  /** Reads a file of the employee's filesystem (own or shared with it), as bytes. */
  async function readSource(employeeId: string, p: string): Promise<Uint8Array> {
    const f = await files.forEmployee(employeeId).read(employeePath(p))
    return f.encoding === 'base64' ? new Uint8Array(Buffer.from(f.content, 'base64')) : textBytes(f.content)
  }

  /** Every file under a directory of the employee's filesystem, relative to it. */
  async function walk(employeeId: string, dir: string, budget: { files: number }): Promise<{ rel: string; path: string }[]> {
    const fs = files.forEmployee(employeeId)
    const out: { rel: string; path: string }[] = []
    const visit = async (d: string, prefix: string) => {
      for (const e of await fs.list(d)) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.type === 'dir') await visit(e.path, rel)
        else {
          if (++budget.files > limits.maxFiles)
            throw new LimitError(`an artifact has at most ${limits.maxFiles} files: publish a smaller directory`)
          out.push({ rel, path: e.path })
        }
      }
    }
    await visit(dir, '')
    return out
  }

  const isDirError = (e: unknown) => isMpError(e, 'validation') && /directory/i.test(errorMessage(e))

  /** The type to publish: a template type, or null for the employee's own page (`html`, or none). */
  const typeOf = (input: PublishInput): TemplateType | null => {
    if (input.type === undefined || input.type === null || input.type === '') return null
    const t = String(input.type).trim().toLowerCase()
    if (t === 'html' || t === 'page' || t === 'file') return null
    const tt = templateType(t)
    if (!tt) throw new ValidationError(`type ${input.type} is not one of data, doc, sheet, slides, form or html`)
    return tt
  }

  async function collect(input: PublishInput): Promise<{
    items: Collected[]
    entry: string
    kind: ArtifactKind
    source?: string
    capabilities?: ArtifactCapabilities
    queries?: Record<string, QueryBinding>
  }> {
    const tt = typeOf(input)
    if (tt) return collectTemplate(input, tt)
    if (input.content !== undefined)
      throw new ValidationError('content is for a type (data, doc, sheet, slides, form): give html, markdown or path')
    const sources = [input.html !== undefined, input.markdown !== undefined, input.path !== undefined].filter(Boolean).length
    if (sources !== 1) throw new ValidationError('give exactly one of html, markdown or path')
    const items = new Map<string, Uint8Array>()
    const budget = { files: 0 }
    const put = (rel: string, bytes: Uint8Array) => {
      const p = reservedCheck(artifactPath(rel))
      if (!items.has(p) && ++budget.files > limits.maxFiles)
        throw new LimitError(`an artifact has at most ${limits.maxFiles} files`)
      if (bytes.length > limits.maxFileBytes)
        throw new LimitError(`${p} is ${bytes.length} bytes: a file of an artifact is at most ${limits.maxFileBytes} bytes`)
      items.set(p, bytes)
    }
    let entry: string | undefined
    let source: string | undefined
    if (input.html !== undefined) {
      entry = artifactPath(input.entry ?? 'index.html')
      put(entry, textBytes(input.html))
    } else if (input.markdown !== undefined) {
      entry = artifactPath(input.entry ?? 'index.md')
      put(entry, textBytes(input.markdown))
    } else {
      const p = employeePath(input.path!)
      source = p
      let bytes: Uint8Array | null = null
      try {
        bytes = await readSource(input.employeeId, p)
      } catch (e) {
        if (!isDirError(e)) throw e
      }
      if (bytes) {
        entry = artifactPath(input.entry ?? basename(p))
        put(entry, bytes)
      } else {
        const found = await walk(input.employeeId, p, budget)
        budget.files = 0
        if (!found.length) throw new ValidationError(`${p} has no files to publish`)
        for (const f of found) put(f.rel, await readSource(input.employeeId, f.path))
        const names = [...items.keys()]
        entry = input.entry
          ? artifactPath(input.entry)
          : (['index.html', 'index.htm', 'index.md', 'README.md'].find((n) => items.has(n)) ??
            (names.length === 1 ? names[0] : undefined))
        if (!entry)
          throw new ValidationError(
            `${p} has no index.html or index.md: name the page to open with entry (one of ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''})`,
          )
      }
    }
    for (const f of input.files ?? []) {
      const from = typeof f === 'string' ? f : f.path
      if (typeof from !== 'string' || !from.trim()) throw new ValidationError('each of files is a path or { path, as }')
      const as = typeof f === 'string' ? basename(employeePath(f)) : (f.as ?? basename(employeePath(f.path)))
      put(as, await readSource(input.employeeId, from))
    }
    if (!items.has(entry)) throw new ValidationError(`the entry ${entry} is not one of the published files`)
    const total = [...items.values()].reduce((n, b) => n + b.length, 0)
    if (total > limits.maxBytes) throw new LimitError(`this artifact is ${total} bytes: at most ${limits.maxBytes} bytes`)
    const kind = input.markdown !== undefined ? 'markdown' : input.html !== undefined ? 'html' : kindOfEntry(entry)
    const { queries, query } = await liveOf(input)
    const capabilities = mergeCapabilities(normalizeCapabilities(input.capabilities), query)
    return {
      ...(queries ? { queries } : {}),
      items: [...items].map(([path, bytes]) => ({ path, bytes })),
      entry,
      kind,
      ...(source ? { source } : {}),
      ...(capabilities ? { capabilities } : {}),
    }
  }

  /** `_kit/` (the design kit) and `_mp/` (the runtime) are the harness's in every version. */
  const reservedCheck = (p: string) => {
    if (p === KIT_DIR || p.startsWith(`${KIT_DIR}/`) || p === '_mp' || p.startsWith('_mp/'))
      throw new ValidationError(`${p}: ${KIT_DIR}/ and _mp/ are reserved for the harness (the design kit and the runtime)`)
    return p
  }

  const needLive = () => {
    if (!live) throw new ValidationError('live queries are not available here: no database can be read')
    return live
  }

  /** The queries an employee's own page declared (`capabilities.query`), bound. */
  async function liveOf(input: PublishInput) {
    const requests = queryRequests((input.capabilities as { query?: unknown } | undefined)?.query)
    if (!Object.keys(requests).length) return {}
    const { bindings, capability } = await needLive().bind(input.employeeId, requests)
    return { queries: bindings, query: { query: capability } }
  }

  /** A typed artifact: its data checked and stored by the type, plus supporting files (images, …). */
  async function collectTemplate(input: PublishInput, tt: TemplateType) {
    if (input.html !== undefined) throw new ValidationError(`html is for your own page: a ${tt} takes content (or path)`)
    const given = [input.content !== undefined, input.markdown !== undefined, input.path !== undefined].filter(Boolean)
    if (given.length !== 1) throw new ValidationError(`a ${tt} takes exactly one of content, markdown or path`)
    let content: unknown = input.content ?? input.markdown
    let fileName: string | undefined
    let source: string | undefined
    if (input.path !== undefined) {
      const p = employeePath(input.path)
      source = p
      fileName = basename(p)
      const bytes = await readSource(input.employeeId, p)
      if (bytes.length > limits.maxFileBytes)
        throw new LimitError(`${p} is ${bytes.length} bytes: a file of an artifact is at most ${limits.maxFileBytes} bytes`)
      content = /\.(xlsx|xlsm|xls|ods)$/i.test(fileName) ? bytes : new TextDecoder().decode(bytes)
    }
    const prepared = prepareTemplate(tt, {
      content,
      ...(fileName ? { fileName } : {}),
      ...(input.options ? { options: input.options } : {}),
    })
    const { queries, query } = await liveOf(input)
    let bound: { queries: Record<string, QueryBinding>; capabilities: ArtifactCapabilities } | undefined
    if (prepared.dashboard) {
      const l = needLive()
      const { dashboard, requests, first } = bindDashboard(
        prepared.dashboard,
        await l.queries(input.employeeId, dashboardQueries(prepared.dashboard)),
      )
      const b = await l.bind(input.employeeId, requests, first)
      checkPanels(dashboard, b.results)
      bound = { queries: b.bindings, capabilities: { query: b.capability } }
      const entry = prepared.files.find((f) => f.path === prepared.entry)!
      const spec = JSON.parse(new TextDecoder().decode(entry.bytes))
      entry.bytes = textBytes(JSON.stringify({ ...spec, dashboard }, null, 2))
    }
    const items = new Map<string, Uint8Array>()
    for (const f of prepared.files) items.set(reservedCheck(artifactPath(f.path)), f.bytes)
    for (const f of input.files ?? []) {
      const from = typeof f === 'string' ? f : f.path
      if (typeof from !== 'string' || !from.trim()) throw new ValidationError('each of files is a path or { path, as }')
      const as = reservedCheck(
        artifactPath(typeof f === 'string' ? basename(employeePath(f)) : (f.as ?? basename(employeePath(f.path)))),
      )
      if (items.has(as)) throw new ValidationError(`${as} is the ${tt}'s own file: name yours differently`)
      if (items.size >= limits.maxFiles) throw new LimitError(`an artifact has at most ${limits.maxFiles} files`)
      const bytes = await readSource(input.employeeId, from)
      if (bytes.length > limits.maxFileBytes)
        throw new LimitError(`${as} is ${bytes.length} bytes: a file of an artifact is at most ${limits.maxFileBytes} bytes`)
      items.set(as, bytes)
    }
    for (const b of items.values())
      if (b.length > limits.maxFileBytes)
        throw new LimitError(`this ${tt} is ${b.length} bytes: a file of an artifact is at most ${limits.maxFileBytes} bytes`)
    const total = [...items.values()].reduce((n, b) => n + b.length, 0)
    if (total > limits.maxBytes) throw new LimitError(`this artifact is ${total} bytes: at most ${limits.maxBytes} bytes`)
    const declared = mergeCapabilities(mergeCapabilities(prepared.capabilities, normalizeCapabilities(input.capabilities)), query)
    const capabilities = mergeCapabilities(declared, bound?.capabilities)
    const all = { ...queries, ...bound?.queries }
    return {
      ...(Object.keys(all).length ? { queries: all } : {}),
      items: [...items].map(([path, bytes]) => ({ path, bytes })),
      entry: prepared.entry,
      kind: prepared.kind as ArtifactKind,
      ...(source ? { source } : {}),
      ...(capabilities ? { capabilities } : {}),
    }
  }

  const dirOf = (artifactId: string, versionId: string) => `/${artifactId}/${versionId}`

  async function store(artifactId: string, versionId: string, items: Collected[]): Promise<ArtifactFile[]> {
    const out: ArtifactFile[] = []
    for (const it of items) {
      await storage.write(ARTIFACTS_OWNER, `${dirOf(artifactId, versionId)}/${it.path}`, it.bytes)
      out.push({ path: it.path, size: it.bytes.length, mime: artifactMime(it.path, it.bytes), sha256: sha256Hex(it.bytes) })
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1))
  }

  const dropDir = (artifactId: string, versionId: string) =>
    storage.delete(ARTIFACTS_OWNER, dirOf(artifactId, versionId), { recursive: true }).catch((e) => {
      if (!isMpError(e, 'not_found')) log.warn('could not remove artifact files', { artifactId, versionId, err: errorMessage(e) })
    })

  async function byCallKey(callKey: string | undefined): Promise<PublishResult | null> {
    if (!callKey) return null
    const [v] = (await records.query<ArtifactVersionData>('artifact_version', { where: { callKey }, limit: 1 })).items
    if (!v) return null
    const a = await records.get<ArtifactData>('artifact', v.data.artifactId)
    return a ? { artifact: a, version: v, created: false } : null
  }

  // ── Sharing ──────────────────────────────────────────────────────────────

  async function record(artifactId: string, action: SharingAction, by: Ref, target?: Ref) {
    await records.create<ArtifactSharingChangeData>(
      'artifact_sharing',
      { artifactId, action, by, at: clock.iso(), ...(target ? { target } : {}) },
      { actor: actorOf(by) },
    )
  }

  const actorOf = (by: Ref): Actor =>
    by.kind === 'contact'
      ? { type: 'contact', id: by.id }
      : by.kind === 'session'
        ? { type: 'session', id: by.id }
        : { type: 'system', id: `${by.kind}:${by.id}` }

  /** Applies a new sharing with compare-and-swap, then records what changed. */
  async function applySharing(id: string, next: (cur: ArtifactSharing) => ArtifactSharing, by: Ref): Promise<Artifact> {
    for (let attempt = 0; ; attempt++) {
      const a = await requireArtifact(id)
      const cur = a.data.sharing
      const want = next(cur)
      const slack = uniq(want.slackChannels ?? [])
      const norm: ArtifactSharing = {
        contacts: uniq(want.contacts),
        channels: uniq(want.channels),
        company: !!want.company,
        ...(slack.length || cur.slackChannels ? { slackChannels: slack } : {}),
      }
      const added = (xs: string[], ys: string[]) => xs.filter((x) => !ys.includes(x))
      const curSlack = cur.slackChannels ?? []
      const changes: { action: SharingAction; target?: Ref }[] = [
        ...added(slack, curSlack).map((id) => ({ action: 'share' as const, target: { kind: 'slack_channel', id } })),
        ...added(curSlack, slack).map((id) => ({ action: 'unshare' as const, target: { kind: 'slack_channel', id } })),
        ...added(norm.contacts, cur.contacts).map((id) => ({ action: 'share' as const, target: { kind: 'contact', id } })),
        ...added(norm.channels, cur.channels).map((id) => ({ action: 'share' as const, target: { kind: 'channel', id } })),
        ...added(cur.contacts, norm.contacts).map((id) => ({ action: 'unshare' as const, target: { kind: 'contact', id } })),
        ...added(cur.channels, norm.channels).map((id) => ({ action: 'unshare' as const, target: { kind: 'channel', id } })),
        ...(norm.company && !cur.company ? [{ action: 'company' as const }] : []),
        ...(!norm.company && cur.company ? [{ action: 'uncompany' as const }] : []),
      ]
      if (!changes.length) return a
      try {
        const updated = await records.transaction(async (tx) => {
          const u = await tx.update<ArtifactData>(
            'artifact',
            id,
            { sharing: norm, updatedAt: clock.iso() },
            { expectedVersion: a.version, actor: actorOf(by) },
          )
          for (const c of changes)
            await tx.create<ArtifactSharingChangeData>(
              'artifact_sharing',
              { artifactId: id, action: c.action, by, at: clock.iso(), ...(c.target ? { target: c.target } : {}) },
              { actor: actorOf(by) },
            )
          return u
        })
        changed(updated, 'sharing')
        return updated
      } catch (e) {
        if (!isMpError(e, 'conflict') || attempt >= 4) throw e
      }
    }
  }

  async function requireArtifact(id: string): Promise<Artifact> {
    const a = await records.get<ArtifactData>('artifact', id)
    if (!a) throw new NotFoundError('artifact', id)
    return a
  }

  async function patchPublic(id: string, fn: (a: Artifact) => ArtifactData['public'] | null, by: Ref): Promise<Artifact> {
    for (let attempt = 0; ; attempt++) {
      const a = await requireArtifact(id)
      const next = fn(a)
      try {
        const u = await records.update<ArtifactData>(
          'artifact',
          id,
          { public: next ?? {}, updatedAt: clock.iso() },
          { expectedVersion: a.version, actor: actorOf(by) },
        )
        changed(u, 'sharing')
        return u
      } catch (e) {
        if (!isMpError(e, 'conflict') || attempt >= 4) throw e
      }
    }
  }

  const requirePublicLinks = () => {
    if (!publicLinks)
      throw new DeniedError(
        'public links are off in this deployment (ARTIFACTS_PUBLIC_LINKS): share with people, a channel or the company',
      )
  }

  // ── The service ──────────────────────────────────────────────────────────

  const service: Artifacts = {
    storage,
    limits,
    runtime,
    board,
    publicLinks,
    publicApproval,

    async publish(input) {
      const again = await byCallKey(input.callKey)
      if (again) return again
      const existing = input.id ? await requireArtifact(input.id) : null
      if (existing && existing.data.ownerEmployeeId !== input.employeeId)
        throw new DeniedError(`${existing.id} is another employee's artifact: publish your own`)
      const title = (input.title ?? existing?.data.title ?? '').trim()
      if (!title) throw new ValidationError('a new artifact needs a title')
      if (title.length > 200) throw new ValidationError('the title is at most 200 characters')
      const description = input.description?.trim() || existing?.data.description
      const { items, entry, kind, source, capabilities, queries } = await collect(input)
      const size = items.reduce((n, i) => n + i.bytes.length, 0)

      if (!existing) {
        const artifactId = newId('art', clock.now())
        const versionId = newId('arv', clock.now())
        const manifest = await store(artifactId, versionId, items)
        const now = clock.iso()
        try {
          const out = await records.transaction(async (tx) => {
            const version = await tx.create<ArtifactVersionData>(
              'artifact_version',
              {
                artifactId,
                version: 1,
                kind,
                title,
                ...(description ? { description } : {}),
                entry,
                files: manifest,
                size,
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                ...(input.runId ? { runId: input.runId } : {}),
                ...(input.callKey ? { callKey: input.callKey } : {}),
                ...(source ? { source } : {}),
                ...(capabilities ? { capabilities } : {}),
                ...(queries ? { queries } : {}),
                createdAt: now,
              },
              { id: versionId, key: versionKey(artifactId, 1), ...(input.actor ? { actor: input.actor } : {}) },
            )
            const artifact = await tx.create<ArtifactData>(
              'artifact',
              {
                title,
                ...(description ? { description } : {}),
                kind,
                ownerEmployeeId: input.employeeId,
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                ...(input.runId ? { runId: input.runId } : {}),
                ...(input.requesterId ? { requesterId: input.requesterId } : {}),
                version: 1,
                versionId,
                entry,
                size,
                files: manifest.length,
                sharing: initialSharing(input.sharing),
                ...(capabilities ? { capabilities } : {}),
                createdAt: now,
                updatedAt: now,
              },
              { id: artifactId, ...(input.actor ? { actor: input.actor } : {}) },
            )
            return { artifact, version }
          })
          changed(out.artifact, 'created')
          return { ...out, created: true }
        } catch (e) {
          await dropDir(artifactId, versionId)
          throw e
        }
      }

      // A new version: the next number, claimed by the version's unique key; the artifact moves to it with
      // compare-and-swap. Two publishes at once both land, one after the other.
      for (let attempt = 0; ; attempt++) {
        const cur = attempt ? await requireArtifact(existing.id) : existing
        const n = cur.data.version + 1
        const versionId = newId('arv', clock.now())
        const manifest = await store(cur.id, versionId, items)
        const now = clock.iso()
        try {
          const out = await records.transaction(async (tx) => {
            const version = await tx.create<ArtifactVersionData>(
              'artifact_version',
              {
                artifactId: cur.id,
                version: n,
                kind,
                title,
                ...(description ? { description } : {}),
                entry,
                files: manifest,
                size,
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                ...(input.runId ? { runId: input.runId } : {}),
                ...(input.callKey ? { callKey: input.callKey } : {}),
                ...(source ? { source } : {}),
                ...(capabilities ? { capabilities } : {}),
                ...(queries ? { queries } : {}),
                createdAt: now,
              },
              { id: versionId, key: versionKey(cur.id, n), ...(input.actor ? { actor: input.actor } : {}) },
            )
            const artifact = await tx.update<ArtifactData>(
              'artifact',
              cur.id,
              {
                title,
                ...(description ? { description } : {}),
                kind,
                version: n,
                versionId,
                entry,
                size,
                files: manifest.length,
                // A version declares what it may do: one without capabilities has none.
                capabilities: (capabilities ?? {}) as ArtifactCapabilities,
                updatedAt: now,
              },
              { expectedVersion: cur.version, ...(input.actor ? { actor: input.actor } : {}) },
            )
            return { artifact, version }
          })
          changed(out.artifact, 'version')
          return { ...out, created: true }
        } catch (e) {
          await dropDir(cur.id, versionId)
          if (!isMpError(e, 'conflict') || attempt >= 4) throw e
        }
      }
    },

    get: (id) => records.get<ArtifactData>('artifact', id),
    require: requireArtifact,

    async list(q = {}) {
      const where: Record<string, string> = {}
      if (q.ownerEmployeeId) where.ownerEmployeeId = q.ownerEmployeeId
      if (q.sessionId) where.sessionId = q.sessionId
      const page = await records.query<ArtifactData>('artifact', {
        where,
        ...(q.text ? { text: q.text } : {}),
        orderBy: { field: 'updatedAt', dir: 'desc' },
        limit: q.limit ?? 500,
      })
      return page.items
    },

    async versions(id) {
      const page = await records.query<ArtifactVersionData>('artifact_version', {
        where: { artifactId: id },
        orderBy: { field: 'version', dir: 'desc' },
        limit: 1000,
      })
      return page.items
    },

    async version(id, n) {
      const a = await requireArtifact(id)
      const v =
        n === undefined || n === a.data.version
          ? await records.get<ArtifactVersionData>('artifact_version', a.data.versionId)
          : await records.getByKey<ArtifactVersionData>('artifact_version', versionKey(id, n))
      if (!v) throw new NotFoundError('artifact version', `${id} v${n ?? a.data.version}`)
      return v
    },

    async readFile(version, raw) {
      const path = artifactPath(raw)
      const file = version.data.files.find((f) => f.path === path)
      if (!file) throw new NotFoundError('artifact file', path)
      const bytes = await storage.read(ARTIFACTS_OWNER, `${dirOf(version.data.artifactId, version.id)}/${path}`)
      return { bytes, file }
    },

    share(id, change, by) {
      return applySharing(
        id,
        (cur) => ({
          contacts: [...cur.contacts, ...(change.add?.contacts ?? [])].filter(
            (c) => !(change.remove?.contacts ?? []).includes(c),
          ),
          channels: [...cur.channels, ...(change.add?.channels ?? [])].filter(
            (c) => !(change.remove?.channels ?? []).includes(c),
          ),
          company: change.remove?.company ? false : change.add?.company ? true : cur.company,
          slackChannels: [...(cur.slackChannels ?? []), ...(change.add?.slackChannels ?? [])].filter(
            (c) => !(change.remove?.slackChannels ?? []).includes(c),
          ),
        }),
        by,
      )
    },

    setSharing(id, next, by) {
      if (!Array.isArray(next.contacts) || !Array.isArray(next.channels))
        throw new ValidationError('contacts and channels are lists')
      if (next.slackChannels !== undefined && !Array.isArray(next.slackChannels))
        throw new ValidationError('slackChannels is a list')
      // Slack channels it's shared with stay unless the new sharing says otherwise (the share dialog doesn't show them).
      return applySharing(id, (cur) => ({ ...next, slackChannels: next.slackChannels ?? cur.slackChannels ?? [] }), by)
    },

    async requestPublic(id, by) {
      requirePublicLinks()
      const a = await requireArtifact(id)
      if (a.data.public?.requestedAt || a.data.public?.approvedAt) return a
      const u = await patchPublic(id, (cur) => ({ ...cur.data.public, requestedAt: clock.iso(), requestedBy: by }), by)
      await record(id, 'public_requested', by)
      return u
    },

    async createPublic(id, by) {
      requirePublicLinks()
      const a = await requireArtifact(id)
      if (a.data.public?.approvedAt && a.data.public.token) return a
      const u = await patchPublic(
        id,
        (cur) => ({
          ...cur.data.public,
          ...(cur.data.public?.requestedAt ? {} : { requestedAt: clock.iso(), requestedBy: by }),
          approvedAt: clock.iso(),
          approvedBy: by.id,
          // 192 random bits: the link is the key.
          token: randomBytes(24).toString('base64url'),
          views: 0,
        }),
        by,
      )
      await record(id, 'public_approved', by)
      return u
    },

    countPublicView(id) {
      views.set(id, (views.get(id) ?? 0) + 1)
      if (!viewTimer) {
        viewTimer = setTimeout(() => void saveViews(), 60_000)
        ;(viewTimer as { unref?: () => void }).unref?.()
      }
    },

    publicViews: (a) => (a.data.public?.views ?? 0) + (views.get(a.id) ?? 0),

    async approvePublic(id, adminContactId) {
      requirePublicLinks()
      const by = { kind: 'contact', id: adminContactId }
      const a = await requireArtifact(id)
      if (a.data.public?.approvedAt && a.data.public.token) return a
      const u = await patchPublic(
        id,
        (cur) => ({
          ...cur.data.public,
          approvedAt: clock.iso(),
          approvedBy: adminContactId,
          token: randomBytes(24).toString('base64url'),
        }),
        by,
      )
      await record(id, 'public_approved', by)
      return u
    },

    async revokePublic(id, by) {
      const a = await requireArtifact(id)
      if (!a.data.public?.requestedAt && !a.data.public?.approvedAt) return a
      const u = await patchPublic(id, () => null, by)
      await record(id, 'public_revoked', by)
      return u
    },

    async history(id) {
      const page = await records.query<ArtifactSharingChangeData>('artifact_sharing', {
        where: { artifactId: id },
        orderBy: { field: 'at', dir: 'asc' },
        limit: 1000,
      })
      return page.items
    },

    async delete(id, actor) {
      const a = await requireArtifact(id)
      const versions = await service.versions(id)
      const history = await service.history(id)
      await records.transaction(async (tx) => {
        for (const h of history) await tx.delete('artifact_sharing', h.id, actor ? { actor } : {})
        for (const v of versions) await tx.delete('artifact_version', v.id, actor ? { actor } : {})
        await tx.delete('artifact', a.id, actor ? { actor } : {})
      })
      await runtime
        .drop(a.id)
        .catch((e) => log.warn('could not remove artifact data', { artifactId: a.id, err: errorMessage(e) }))
      await storage.delete(ARTIFACTS_OWNER, `/${a.id}`, { recursive: true }).catch((e) => {
        if (!isMpError(e, 'not_found')) log.warn('could not remove artifact files', { artifactId: a.id, err: errorMessage(e) })
      })
      changed(a, 'deleted')
    },

    async byPublicToken(token) {
      if (!publicLinks || !token || token.length < 16) return null
      const [a] = (
        await records.query<ArtifactData>('artifact', { where: [{ field: 'public.token', op: 'eq', value: token }], limit: 1 })
      ).items
      return a && isPublic(a, publicLinks) && a.data.public?.token === token ? a : null
    },

    canView: canViewArtifact,
    canManage: canManageArtifact,
    isPublic: (a) => isPublic(a, publicLinks),
    link,
    url: (id) => (deps.originLinks ? deps.originLinks.standalone(id) : link(id)),
    publicUrl: (a) => (isPublic(a, publicLinks) && deps.originLinks ? deps.originLinks.public(a.data.public!.token!) : null),
  }
  return service
}
