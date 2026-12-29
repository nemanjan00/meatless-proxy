/**
 * What an artifact is (docs/spec.md#artifacts). The types the harness supplies a page for, filled with data by the
 * employee: `data` (a dashboard or report: stats, charts, tables, each number with its source), `doc` (a long-form
 * Markdown document), `sheet` (a grid: sort, filter, formulas, CSV and .xlsx download), `slides` (a deck) and `form`
 * (fields whose submissions go to the artifact's database), `whiteboard` (a tldraw board people and the employee edit
 * together, live). And the employee's own pages: `html`, `markdown` (a Markdown file, shown like a doc) and `file` (a
 * CSV shown as a table, an image, anything else as a download).
 */
export type ArtifactKind = 'html' | 'markdown' | 'file' | 'data' | 'doc' | 'sheet' | 'slides' | 'form' | 'whiteboard'

/** One field of a form, or of a collection's schema (what viewers' writes are checked against on the server). */
export interface ArtifactFormField {
  /** The key in the stored document: a letter, then letters, digits and `_`. */
  name: string
  label?: string
  type: 'text' | 'textarea' | 'email' | 'url' | 'number' | 'date' | 'select' | 'multiselect' | 'checkbox' | 'rating'
  required?: boolean
  /** `select` and `multiselect`. */
  options?: string[]
  /** `number` and `rating` (rating: 1..max, default 5); `text`/`textarea`: max is the length. */
  min?: number
  max?: number
  placeholder?: string
  help?: string
}

/** What a collection of an artifact's database allows viewers (the employee may always do everything). */
export interface ArtifactCollectionRule {
  /** Documents viewers write must match these fields (unknown keys refused). */
  schema?: ArtifactFormField[]
  /** One document per viewer: its id is the viewer's, and only they write it. */
  perViewer?: boolean
  /** `own`: viewers see and change only documents they created (a form's submissions). Default `all`. */
  visibility?: 'all' | 'own'
  /** Viewers only read it; the employee writes it (numbers it keeps up to date). */
  readOnly?: boolean
  /** Anyone with an approved public link may add documents (rate limited, schema required). */
  public?: boolean
  /** Writes by viewers wake the publishing session as events (overrides `db.notify`). */
  notify?: boolean
}

/**
 * What a page may do at run time (docs/spec.md#artifact-runtime), declared at publishing. Only what is declared is
 * available to the page (`vegan.use(name)`), and only inside the harness's viewer, for people it is shared with.
 */
export interface ArtifactCapabilities {
  /** A database shared by everyone who may open it: collections of JSON documents. */
  db?: { notify?: boolean; collections?: Record<string, ArtifactCollectionRule> }
  /** Who is viewing (id, name), and a small store of their own that persists on the server. */
  viewer?: Record<string, never>
  /** Viewers upload files (types and size capped); the employee can read them. */
  files?: { maxBytes?: number; types?: string[]; notify?: boolean }
  /** The page asks the employee a question; the answer comes back to the page. Always wakes the session. */
  ask?: Record<string, never>
  /**
   * A whiteboard's live board (`whiteboard` artifacts only): who may change it, everyone it is shared with (default) or
   * only managers (admins and the person it was made for). People with a public link only look.
   */
  board?: { editors?: 'everyone' | 'managers' }
  /**
   * Queries of the employee's databases the page runs while it is viewed, by name, with the parameters viewers may set
   * (docs/spec.md#live-data). What the queries are stays on the server.
   */
  query?: Record<string, { params: ArtifactQueryParam[]; refresh: number }>
}

/** A parameter of a live query that viewers set. */
export interface ArtifactQueryParam {
  name: string
  /** string, number, integer, boolean, date, datetime, string[] or number[]. Dates may be relative: `now-7d`. */
  type: string
  options?: (string | number)[]
  optional?: boolean
}

/** What a live query answered. */
export interface ArtifactQueryResult {
  columns: string[]
  rows: unknown[][]
  /** Whether there were more rows than a page gets. */
  truncated: boolean
  /** ISO: when the database was asked. */
  at: string
  /** The query fails now: these are the last rows it gave. */
  stale?: boolean
}

/** Who can see an artifact, in short, for lists. */
export interface ArtifactAccessSummary {
  /** `private` (the requester and admins), `shared` (people or channels), `company` (everyone signed in), `public`. */
  level: 'private' | 'shared' | 'company' | 'public'
  people: number
  channels: number
  /** e.g. "Ana and admins", "2 people, #design", "Everyone", "Anyone with the link". */
  label: string
}

/** An artifact as lists show it (docs/spec.md#artifacts). */
export interface ArtifactSummary {
  id: string
  title: string
  description?: string
  kind: ArtifactKind
  ownerEmployeeId: string
  ownerName: string
  /** The current version. */
  version: number
  entry: string
  size: number
  files: number
  sessionId?: string
  requesterId?: string
  requesterName?: string
  createdAt: string
  updatedAt: string
  access: ArtifactAccessSummary
  /** The link to it in the harness's dashboard: `<PUBLIC_URL>/a/<id>` (title bar, versions, sharing, data). */
  link: string
  /**
   * Its own link on the artifact origin: the artifact alone, full screen, no harness around it (people it is shared
   * with; a browser that wasn't handed it goes through sign-in once). What to copy and post.
   */
  url?: string
  /** What the page may do at run time, when it declared anything. */
  capabilities?: ArtifactCapabilities
  /**
   * A picture of its page (WebP, 640×400), served by the harness to whoever may open it: `/api/artifacts/:id/thumbnail`
   * with the version it shows. Missing while none was taken (pending, failed, thumbnails off or no Docker): the UI
   * draws its placeholder. It may show an earlier version while the newest is being captured (`thumbnailVersion`).
   */
  thumbnailUrl?: string
  thumbnailVersion?: number
}

export interface ArtifactFileItem {
  path: string
  size: number
  mime: string
  sha256: string
}

export interface ArtifactVersionItem {
  version: number
  title: string
  entry: string
  size: number
  files: ArtifactFileItem[]
  sessionId?: string
  runId?: string
  source?: string
  createdAt: string
}

export interface ArtifactSharingItem {
  action: 'share' | 'unshare' | 'company' | 'uncompany' | 'public_requested' | 'public_approved' | 'public_revoked'
  target?: { kind: string; id: string; name?: string }
  by: { kind: string; id: string; name?: string }
  at: string
}

export interface ArtifactDetail extends ArtifactSummary {
  versions: ArtifactVersionItem[]
  sharing: {
    /**
     * People, with their personal link for managers: it opens the artifact as that person without signing in (most
     * people use the employees from Slack and have no login), until it expires or they are taken off.
     */
    contacts: { id: string; name: string; link?: string; linkExpiresAt?: string }[]
    channels: { id: string; name: string }[]
    company: boolean
    /** Slack channels: their members now (shared by the employee, e.g. `artifacts.share` with `slack_channel:C…`). */
    slackChannels?: { id: string }[]
  }
  public: {
    /** The deployment allows public links (`ARTIFACTS_PUBLIC_LINKS`). */
    enabled: boolean
    /** A public link needs an admin's approval here (`ARTIFACTS_PUBLIC_APPROVAL`). */
    approval?: boolean
    /** Loads of the public link's page. */
    views?: number
    requestedAt?: string
    approvedAt?: string
    /** The public URL, while it's public (admins and the requester see it). */
    url?: string
  }
  history: ArtifactSharingItem[]
  /** You may change who sees it (admins and the requester). */
  canManage: boolean
  /** You may approve a public link (admins, with public links on). */
  canApprovePublic: boolean
  /** Artifacts are served on the preview origin; false when it isn't running (they can't be opened). */
  viewable: boolean
  /** What its runtime stored (managers: admins and the requester), when it declared capabilities. */
  data?: ArtifactDataSummary
}

/** What an artifact's runtime holds: its database's collections, uploaded files, questions. */
export interface ArtifactDataSummary {
  collections: { name: string; docs: number }[]
  files: number
  asks: { pending: number; answered: number }
  /** Bytes of documents and viewer stores together. */
  bytes: number
}

/** Who wrote something, as the page and the UI see it. */
export interface ArtifactAuthor {
  /** `contact`, `employee`, or `public` (someone with the public link). */
  kind: string
  id: string
  name?: string
}

/** A document of an artifact's database. `version` counts its writes (compare-and-swap with `ifVersion`). */
export interface ArtifactDoc {
  id: string
  collection: string
  value: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
  /** Names only when the artifact declared `viewer` (or for managers in the UI). */
  createdBy?: ArtifactAuthor
  updatedBy?: ArtifactAuthor
  /** Whether the viewer asking created it. */
  mine: boolean
}

export interface ArtifactUpload {
  id: string
  name: string
  type: string
  size: number
  createdAt: string
  by?: ArtifactAuthor
  mine: boolean
}

export interface ArtifactAsk {
  id: string
  question: string
  status: 'pending' | 'answered'
  answer?: string
  createdAt: string
  answeredAt?: string
  by?: ArtifactAuthor
}

/** A condition of `db.query`: equality, or `{ $gt | $gte | $lt | $lte | $ne | $in | $contains: value }`. */
export type ArtifactWhere = Record<string, unknown>

/**
 * The runtime calls a page makes through the harness viewer (`POST /api/artifacts/:id/rpc`), as the signed-in viewer,
 * scoped to the artifact. The SDK (`window.vegan`, `_kit/sdk.js`) sends them to the frame's host by `postMessage`;
 * the host checks them (`parseBridgeRequest` in the web UI) and relays them here.
 */
export type ArtifactRpc =
  | { op: 'hello'; args?: Record<string, never> }
  | { op: 'db.get'; args: { collection: string; id: string } }
  | {
      op: 'db.query'
      args: {
        collection: string
        where?: ArtifactWhere
        orderBy?: { field: string; dir?: 'asc' | 'desc' }
        limit?: number
        /** The `next` of the previous page. */
        after?: string
        /** ISO: documents updated since (for polling). */
        since?: string
      }
    }
  | { op: 'db.set'; args: { collection: string; id?: string; value: Record<string, unknown>; ifVersion?: number } }
  | { op: 'db.update'; args: { collection: string; id: string; patch: Record<string, unknown>; ifVersion?: number } }
  | { op: 'db.delete'; args: { collection: string; id: string; ifVersion?: number } }
  | { op: 'viewer.get'; args: { key: string } }
  | { op: 'viewer.set'; args: { key: string; value: unknown } }
  | { op: 'viewer.delete'; args: { key: string } }
  | { op: 'viewer.keys'; args?: Record<string, never> }
  | { op: 'files.upload'; args: { name: string; type: string; base64: string } }
  | { op: 'files.list'; args?: Record<string, never> }
  | { op: 'files.get'; args: { id: string } }
  | { op: 'ask.create'; args: { question: string } }
  | { op: 'ask.get'; args: { id: string } }
  | { op: 'ask.list'; args?: Record<string, never> }
  | { op: 'query.run'; args: { name: string; args?: Record<string, unknown>; fresh?: boolean } }
  | { op: 'board.open'; args: { session?: string } }
  | {
      op: 'board.push'
      args: {
        session: string
        /** New or replaced tldraw records. */
        put?: Record<string, unknown>[]
        /** Changed fields of records the board has: `{ id, set: { x: 10, 'props.color': 'red' } }`. */
        patch?: { id: string; set: Record<string, unknown> }[]
        remove?: string[]
      }
    }
  | { op: 'board.pull'; args: { since?: number; epoch?: string; wait?: number } }
  | {
      op: 'board.presence'
      args: { session: string; cursor?: { x: number; y: number } | null; selection?: string[]; pageId?: string; gone?: boolean }
    }
  | { op: 'board.ask'; args: { text?: string; selection?: string[] } }
  | { op: 'board.undo'; args: { change?: string } }

export type ArtifactRpcOp = ArtifactRpc['op']

export const ARTIFACT_RPC_OPS: readonly ArtifactRpcOp[] = [
  'hello',
  'db.get',
  'db.query',
  'db.set',
  'db.update',
  'db.delete',
  'viewer.get',
  'viewer.set',
  'viewer.delete',
  'viewer.keys',
  'files.upload',
  'files.list',
  'files.get',
  'ask.create',
  'ask.get',
  'ask.list',
  'query.run',
  'board.open',
  'board.push',
  'board.pull',
  'board.presence',
  'board.ask',
  'board.undo',
]

/** Whiteboard ops: they have a budget of their own (cursors and edits are many and small). */
export const BOARD_RPC_OPS: readonly ArtifactRpcOp[] = [
  'board.open',
  'board.push',
  'board.pull',
  'board.presence',
  'board.ask',
  'board.undo',
]

/** What `hello` answers: what the page may use, and who is viewing (with `viewer`). */
export interface ArtifactHello {
  artifact: { id: string; title: string; version: number }
  capabilities: ArtifactCapabilities
  viewer?: { id: string; name: string }
}

/**
 * The bridge between an artifact page and the harness viewer framing it (`postMessage`, docs/spec.md#artifact-runtime).
 * Page to host: `{ vegan: 1, id, op, args }`. Host to page: `{ vegan: 1, id, ok: true, result }` or
 * `{ vegan: 1, id, ok: false, error: { code, message } }`, and pushes `{ vegan: 1, event, ... }`:
 * `theme` (`{ theme: 'light' | 'dark' }`), `hot.snapshot` (the host asks for the page's state before it reloads it
 * with a new version; the page answers `{ vegan: 1, op: 'hot.snapshot', id, args: { data } }`) and `hot.data` (after
 * the reload: `{ data }`, the snapshot to start from).
 */
export const ARTIFACT_BRIDGE_VERSION = 1

/** Limits of the runtime (the server enforces them; the host checks the size before relaying). */
export const ARTIFACT_RUNTIME_LIMITS = {
  /** Bytes of one document's JSON, or one viewer store value. */
  docBytes: 64 * 1024,
  /** Documents per collection. */
  collectionDocs: 5000,
  /** Bytes of all documents and viewer stores of one artifact. */
  artifactBytes: 20 * 1024 * 1024,
  /** Bytes of one uploaded file (a lower `files.maxBytes` may apply). */
  fileBytes: 10 * 1024 * 1024,
  /** Bytes of all uploaded files of one artifact. */
  filesBytes: 100 * 1024 * 1024,
  /** Characters of a question. */
  questionChars: 4000,
} as const

/** A short-lived link to open a version on the artifact origin. */
export interface ArtifactOpen {
  url: string
  origin: string
  expiresAt: string
  /** When the path it opens stops working (the frame opens it again before then). */
  pathExpiresAt?: string
  /** The `sandbox` to frame it with (never `allow-same-origin`). */
  sandbox: string
}

export interface ArtifactListQuery {
  employeeId?: string
  sessionId?: string
  q?: string
}

export interface ArtifactSharingInput {
  contacts: string[]
  channels: string[]
  company: boolean
}

/** The routes of this section (merged into `ROUTES`). */
export const ARTIFACTS_ROUTES = {
  listArtifacts: ['GET', '/api/artifacts'],
  artifact: ['GET', '/api/artifacts/:id'],
  openArtifact: ['POST', '/api/artifacts/:id/open'],
  shareArtifact: ['PUT', '/api/artifacts/:id/sharing'],
  artifactPublic: ['POST', '/api/artifacts/:id/public'],
  deleteArtifact: ['DELETE', '/api/artifacts/:id'],
  artifactRpc: ['POST', '/api/artifacts/:id/rpc'],
  artifactCollection: ['GET', '/api/artifacts/:id/collections/:name'],
  /** The same as CSV (`?format=csv`): `collectionCsvUrl` builds its URL. */
  artifactCollectionCsv: ['GET', '/api/artifacts/:id/collections/:name'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ArtifactsApi {
  /** `GET /api/artifacts?employeeId&sessionId&q` → the artifacts you may see, newest first. */
  listArtifacts(q?: ArtifactListQuery): Promise<ArtifactSummary[]>
  /** `GET /api/artifacts/:id` → an artifact with its versions, sharing and history (404 when you may not see it). */
  artifact(id: string): Promise<ArtifactDetail>
  /** `POST /api/artifacts/:id/open` body `{ version?, download? }` → a link to it on the artifact origin, for you. */
  openArtifact(id: string, body?: { version?: number; download?: boolean }): Promise<ArtifactOpen>
  /** `PUT /api/artifacts/:id/sharing` → who sees it besides the requester and admins. Admins and the requester. */
  shareArtifact(id: string, body: ArtifactSharingInput): Promise<ArtifactDetail>
  /**
   * `POST /api/artifacts/:id/public` body `{ action }`: `create` the public link (admins and the requester; with
   * approval required, a non-admin's asks instead), `request` one, `approve` it (admins), `revoke` it.
   */
  artifactPublic(id: string, action: 'create' | 'request' | 'approve' | 'revoke'): Promise<ArtifactDetail>
  /** `DELETE /api/artifacts/:id` → deletes it with every version. Admins. */
  deleteArtifact(id: string): Promise<void>
  /**
   * `POST /api/artifacts/:id/rpc` body `{ op, args }` → `{ result }`: a runtime call of the page, as you (anyone it is
   * shared with), for what it declared. The harness viewer relays the page's bridge messages here.
   */
  artifactRpc<T = unknown>(id: string, call: ArtifactRpc): Promise<T>
  /**
   * `GET /api/artifacts/:id/collections/:name` → every document of a collection with who wrote it (managers: admins
   * and the requester). `collectionCsvUrl` is the same as CSV (`?format=csv`).
   */
  artifactCollection(id: string, name: string): Promise<{ docs: ArtifactDoc[] }>
  collectionCsvUrl(id: string, name: string): string
}

type Call = <T>(
  route: keyof typeof ARTIFACTS_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ArtifactsApi` half of `createApiClient`. */
export function artifactsMethods(call: Call, base = ''): ArtifactsApi {
  return {
    listArtifacts: (q = {}) => call('listArtifacts', undefined, { ...q }),
    artifact: (id) => call('artifact', { id }),
    openArtifact: (id, body = {}) => call('openArtifact', { id }, undefined, body),
    shareArtifact: (id, body) => call('shareArtifact', { id }, undefined, body),
    artifactPublic: (id, action) => call('artifactPublic', { id }, undefined, { action }),
    deleteArtifact: (id) => call('deleteArtifact', { id }),
    artifactRpc: async <T>(id: string, rpc: ArtifactRpc) =>
      (await call<{ result: T }>('artifactRpc', { id }, undefined, { op: rpc.op, args: rpc.args ?? {} })).result,
    artifactCollection: (id, name) => call('artifactCollection', { id, name }),
    collectionCsvUrl: (id, name) =>
      `${base}/api/artifacts/${encodeURIComponent(id)}/collections/${encodeURIComponent(name)}?format=csv`,
  }
}

/** The artifact id in a link to one (`…/a/art_…`), or null. */
export function artifactIdOfLink(href: string): string | null {
  // The dashboard's `/a/<id>`, and the artifact's own link on the artifact origin (`/<id>`, or `…/artifacts/s/<id>`).
  const m = /(?:^|\/)(?:a\/|s\/)?(art_[0-9A-Za-z]+)(?:[/?#]|$)/.exec(href)
  return m ? m[1]! : null
}

/** Every artifact link in a text, in order, without repeats. */
export function artifactLinksIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/(?:https?:\/\/[^\s<>()]+)?\/(?:a\/|s\/)?(art_[0-9A-Za-z]+)\b/g))
    if (!out.includes(m[1]!)) out.push(m[1]!)
  return out
}
