import {
  ConflictError,
  DeniedError,
  NotFoundError,
  ValidationError,
  errorMessage,
  systemClock,
  type Clock,
  type EventBus,
  type KindSchema,
  type Logger,
} from '@mp/core'
import type { Records } from '@mp/records'
import type { Actor, StoredRecord } from '@mp/store'
import {
  OWN_SKILLS_MOVED_TO,
  SHARED_DIR,
  SKILLS_DIR,
  SKILLS_READ_ONLY,
  basename,
  employeePath,
  guessMime,
  isWithin,
  SANDBOX_FILES_DIR,
} from './paths.ts'
import { memoryStorage, type FileStorage, type StoredStat } from './storage.ts'
import { DEFAULT_TMP_TTL_MS, TMP_DIR, checkTtl, expiryKey, expirySchema, isTmpPath, type Expiry, type ExpiryData } from './tmp.ts'

export type Encoding = 'utf8' | 'base64'
export type SharePermission = 'read' | 'write'

/**
 * A sharing grant: the one thing about employee files kept in the database. The files themselves
 * live in `FileStorage` (a directory on a volume).
 */
export const shareSchema: KindSchema = {
  kind: 'fs_share',
  prefix: 'fsh',
  description: "A file or directory of an employee's filesystem shared with a person or another employee.",
  titleField: 'path',
  core: [
    { name: 'ownerEmployeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'path', type: 'string', required: true, description: 'A file, or a directory covering everything under it.' },
    { name: 'withContactId', type: 'ref', ref: 'contact', required: true, description: "A person, or an employee's contact." },
    { name: 'permission', type: 'enum', values: ['read', 'write'], required: true },
  ],
}

export interface ShareData extends Record<string, unknown> {
  ownerEmployeeId: string
  path: string
  withContactId: string
  permission: SharePermission
}

export type Share = StoredRecord<ShareData>

/** Bus topic published on every change made through the files service. */
export const FILE_CHANGED = 'file.changed'

export interface FileChanged {
  /** Whose filesystem changed. */
  ownerEmployeeId: string
  op: 'write' | 'delete' | 'move'
  /** Path in the owner's filesystem (the new path, for a move). */
  path: string
  /** The old path, for a move. */
  from?: string
  actor?: Actor
}

/** A file as the reader sees it. `path` is the reader's path (under `/shared/<owner>` for shared files). */
export interface FileView {
  /** `<ownerEmployeeId>:<ownerPath>`. */
  id: string
  path: string
  ownerEmployeeId: string
  /** The path in the owner's filesystem. */
  ownerPath: string
  content: string
  encoding: Encoding
  size: number
  mime: string
  /** Changes with every write (the modification time in ms). Pass it back as `expectedVersion`. */
  version: number
  updatedAt: string
  /** Files under `/tmp`: when the file expires and is deleted. */
  expiresAt?: string
}

export interface DirEntry {
  name: string
  path: string
  type: 'file' | 'dir'
  size?: number
  mime?: string
  version?: number
  updatedAt?: string
  /** Files under `/tmp`: when the file expires and is deleted. */
  expiresAt?: string
}

export interface WriteFileOptions {
  encoding?: Encoding
  mime?: string
  /**
   * Files under `/tmp` only: the file expires this long after the write instead of the default TTL after
   * its last modification. A later write without it puts the file back on the default.
   */
  expiresInMs?: number
  /** Compare-and-swap against the current file version. */
  expectedVersion?: number
  actor?: Actor
}

/** Operations for one reader. */
export interface FsView {
  list(dir?: string): Promise<DirEntry[]>
  read(path: string): Promise<FileView>
  write(path: string, content: string, opts?: WriteFileOptions): Promise<FileView>
  move(from: string, to: string, opts?: { overwrite?: boolean; actor?: Actor }): Promise<void>
  delete(path: string, opts?: { recursive?: boolean; actor?: Actor }): Promise<void>
}

export interface FilesService {
  /** Where the files are. */
  readonly storage: FileStorage
  /** Lists a directory: own files, `/shared` (owners sharing with you), `/shared/<ownerEmployeeId>/…` (what they share). */
  list(employeeId: string, dir?: string): Promise<DirEntry[]>
  read(employeeId: string, path: string): Promise<FileView>
  /** Creates or replaces a file. Writing under `/shared/<owner>/…` needs a `write` share. */
  write(employeeId: string, path: string, content: string, opts?: WriteFileOptions): Promise<FileView>
  /** Moves a file or a directory within one filesystem. Shares of what moved move with it. */
  move(employeeId: string, from: string, to: string, opts?: { overwrite?: boolean; actor?: Actor }): Promise<void>
  /** Deletes a file, or a directory with `recursive`. Shares of what was deleted are removed. */
  delete(employeeId: string, path: string, opts?: { recursive?: boolean; actor?: Actor }): Promise<void>
  /** Shares a file or directory (by prefix). Sharing the same path with the same contact again changes the permission. */
  share(
    ownerEmployeeId: string,
    path: string,
    withContactId: string,
    permission?: SharePermission,
    opts?: { actor?: Actor },
  ): Promise<Share>
  unshare(ownerEmployeeId: string, path: string, withContactId: string, opts?: { actor?: Actor }): Promise<void>
  /** Shares received by a contact. */
  sharedWith(contactId: string): Promise<Share[]>
  /** Shares made by an employee. */
  sharesOf(ownerEmployeeId: string): Promise<Share[]>
  /** Whether a share's path no longer exists (a dangling grant: ignored in listings and mounts until the path is back). */
  isDangling(share: Share): Promise<boolean>
  /** The contact id of an employee, which shares are matched against. */
  contactOf(employeeId: string): Promise<string | null>
  /** Publishes `FILE_CHANGED` for changes made outside the service (e.g. by code in a sandbox). */
  notifyChanged(change: FileChanged): void
  /**
   * Deletes the expired files under `/tmp` of each owner (and empty directories there older than the TTL),
   * with their grants, publishing `FILE_CHANGED` deletes. Safe to run concurrently and to interrupt: a file
   * changed since it was looked at is kept, and what another sweep deleted first is skipped.
   */
  sweepTmp(opts: { owners: string[]; now?: number; actor?: Actor }): Promise<{ deleted: number }>
  /**
   * With the skill tree on: moves each owner's own top-level `/skills` directory (written before `/skills` was the
   * skill tree, which hides it) to `/my-skills` (or `/my-skills-2`…), with its grants. Idempotent.
   */
  moveOwnSkillsDirs(opts: { owners: string[]; actor?: Actor }): Promise<{ moved: { owner: string; to: string }[] }>
  /** The storage owner of the read-only `/skills` tree, when it is on. */
  readonly skillsOwner: string | null
  /** How long a file under `/tmp` lives after its last modification by default. */
  readonly tmpTtlMs: number
  /** The same operations for an employee, bound to it. */
  forEmployee(employeeId: string): FsView
  /** Access for a person (a contact without a filesystem of its own): only `/shared` paths. */
  forContact(contactId: string): FsView
}

export interface FilesDeps {
  records: Records
  /** Where file contents live. Default: `memoryStorage()`. */
  storage?: FileStorage
  /** Receives `FILE_CHANGED`. */
  bus?: EventBus
  /**
   * The contact id of an employee, used to match shares. Defaults to the
   * `contactId` of the `employee` record, when that kind is registered.
   */
  contactOf?: (employeeId: string) => Promise<string | null | undefined> | string | null | undefined
  /** For expiry under `/tmp`. Default: the system clock. */
  clock?: Clock
  /** How long a file under `/tmp` lives after its last modification. Default `DEFAULT_TMP_TTL_MS` (7 days). */
  tmpTtlMs?: number
  /** Reports what a sweep couldn't delete. */
  logger?: Logger
  /**
   * The storage owner of the skill tree (`SKILLS_OWNER`): employees then read it at `/skills`, read-only (writes,
   * moves, deletes and shares there are refused with `SKILLS_READ_ONLY`), and an own top-level `skills` directory
   * is hidden like `shared`. Without it `/skills` is an ordinary path.
   */
  skillsOwner?: string
}

interface Reader {
  employeeId: string | null
  contactId: string | null
}

type Target =
  | { virtual: true }
  | {
      virtual: false
      owner: string
      /** Path in the owner's filesystem. */
      path: string
      /** What to put in front of owner paths to get the reader's path. */
      prefix: string
      shared: boolean
      /** The skill tree: read-only for everyone. */
      readOnly?: boolean
    }

const shareKey = (owner: string, path: string, contact: string) => `${owner}:${path}:${contact}`
// A plain character-class loop: a grouped repetition overflows the regex stack on megabytes of base64.
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/
const isBase64 = (s: string) => s.length % 4 === 0 && BASE64_CHARS.test(s)
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Content as text when it is valid UTF-8 without NUL bytes, else base64. */
/**
 * Why a file under `/tmp` may not be there: code.run's own `/tmp` isn't the filesystem's (that is `/work/files/tmp`
 * in code.run). Live, a cell saved a CSV to its /tmp and publishing /tmp/… said only that it wasn't found.
 */
const TMP_HINT = ` (this /tmp is your filesystem's, which code.run sees as ${SANDBOX_FILES_DIR}/tmp; code.run's own /tmp isn't kept: save there to ${SANDBOX_FILES_DIR}/… instead)`

export function encodeContent(bytes: Uint8Array): { content: string; encoding: Encoding } {
  if (!bytes.includes(0)) {
    try {
      return { content: utf8.decode(bytes), encoding: 'utf8' }
    } catch {
      // not text
    }
  }
  return { content: Buffer.from(bytes).toString('base64'), encoding: 'base64' }
}

export function decodeContent(content: string, encoding: Encoding): Uint8Array {
  if (typeof content !== 'string') throw new ValidationError('content must be a string')
  if (encoding === 'utf8') return new TextEncoder().encode(content)
  if (!isBase64(content)) throw new ValidationError('content is not valid base64')
  return new Uint8Array(Buffer.from(content, 'base64'))
}

/** The version a file's stat stands for. */
export const versionOf = (s: StoredStat) => Math.floor(s.mtimeMs)

/** Registers the `fs_share` kind and returns the filesystem service. */
export function createFiles({
  records,
  storage = memoryStorage(),
  bus,
  contactOf,
  clock = systemClock,
  tmpTtlMs = DEFAULT_TMP_TTL_MS,
  logger,
  skillsOwner,
}: FilesDeps): FilesService {
  if (!records.kinds.has('fs_share')) records.kinds.define(shareSchema)
  if (!records.kinds.has('fs_expiry')) records.kinds.define(expirySchema)
  if (!(tmpTtlMs > 0)) throw new ValidationError('tmpTtlMs must be positive')

  const resolveContact = async (employeeId: string): Promise<string | null> => {
    if (contactOf) return (await contactOf(employeeId)) ?? null
    if (!records.kinds.has('employee')) return null
    const e = await records.get<{ contactId?: string }>('employee', employeeId)
    return e?.data.contactId ?? null
  }

  const readerOf = async (employeeId: string): Promise<Reader> => ({ employeeId, contactId: await resolveContact(employeeId) })

  const changed = (c: FileChanged) => {
    bus?.publish(FILE_CHANGED, c)
  }

  const resolve = (reader: Reader, raw: string): Target => {
    const path = employeePath(raw)
    if (path === SHARED_DIR) return { virtual: true }
    if (skillsOwner && isWithin(SKILLS_DIR, path)) {
      if (!reader.employeeId) throw new DeniedError('only paths under /shared are available')
      return {
        virtual: false,
        owner: skillsOwner,
        path: path.slice(SKILLS_DIR.length) || '/',
        prefix: SKILLS_DIR,
        shared: false,
        readOnly: true,
      }
    }
    if (isWithin(SHARED_DIR, path)) {
      const [, , owner, ...rest] = path.split('/')
      const ownPath = `/${rest.join('/')}`
      if (owner === reader.employeeId) return { virtual: false, owner, path: ownPath, prefix: '', shared: false }
      return { virtual: false, owner: owner!, path: ownPath, prefix: `${SHARED_DIR}/${owner}`, shared: true }
    }
    if (!reader.employeeId) throw new DeniedError('only paths under /shared are available')
    return { virtual: false, owner: reader.employeeId, path, prefix: '', shared: false }
  }

  const sharesFor = async (owner: string, contactId: string | null) =>
    contactId
      ? (await records.query<ShareData>('fs_share', { where: { ownerEmployeeId: owner, withContactId: contactId } })).items
      : []

  const permission = (shares: Share[], path: string): SharePermission | null => {
    let best: SharePermission | null = null
    for (const s of shares) if (isWithin(s.data.path, path)) best = s.data.permission === 'write' ? 'write' : (best ?? 'read')
    return best
  }

  /** Throws `DeniedError` unless the reader may access the target as asked. Returns the shares that apply. */
  const authorize = async (reader: Reader, t: Extract<Target, { virtual: false }>, need: SharePermission): Promise<Share[]> => {
    if (t.readOnly && need === 'write') throw new DeniedError(SKILLS_READ_ONLY, { path: `${t.prefix}${t.path}` })
    if (!t.shared) return []
    const shares = await sharesFor(t.owner, reader.contactId)
    const p = permission(shares, t.path)
    if (!p || (need === 'write' && p !== 'write'))
      throw new DeniedError(`no ${need} access to ${t.prefix}${t.path === '/' ? '' : t.path}`, { owner: t.owner, path: t.path })
    return shares
  }

  const isDangling = async (s: Share) => (await storage.stat(s.data.ownerEmployeeId, s.data.path).catch(() => null)) === null

  // ─── /tmp expiry ───
  // The default needs no state: a file's expiry is its modification time plus the TTL. Only a lifetime a
  // write asked for is a record, and only for the version it was written as.

  /** The expiry records of an owner under a path, by path. */
  const expiriesOf = async (owner: string, under = TMP_DIR): Promise<Map<string, Expiry>> => {
    const { items } = await records.query<ExpiryData>('fs_expiry', { where: { ownerEmployeeId: owner } })
    return new Map(items.filter((r) => isWithin(under, r.data.path)).map((r) => [r.data.path, r]))
  }

  /** When a file under `/tmp` expires, in ms. */
  const expiryOf = (s: StoredStat, rec: Expiry | null | undefined) =>
    rec && rec.data.version === versionOf(s) ? Date.parse(rec.data.expiresAt) : versionOf(s) + tmpTtlMs

  const dropRecord = async (kind: string, id: string, actor?: Actor) => {
    try {
      await records.delete(kind, id, { cascade: true, ...(actor ? { actor } : {}) })
    } catch (e) {
      // Another sweep or delete got there first.
      if (!(e instanceof NotFoundError)) throw e
    }
  }

  /** Gives one version of a file a lifetime of its own. */
  const setExpiry = async (owner: string, path: string, version: number, expiresAt: number, actor?: Actor) => {
    const data: ExpiryData = { ownerEmployeeId: owner, path, version, expiresAt: new Date(expiresAt).toISOString() }
    const key = expiryKey(owner, path)
    const o = actor ? { actor } : {}
    const existing = await records.getByKey<ExpiryData>('fs_expiry', key)
    if (existing) return records.update<ExpiryData>('fs_expiry', existing.id, data, o)
    try {
      return await records.create<ExpiryData>('fs_expiry', data, { ...o, key })
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e
      const again = await records.getByKey<ExpiryData>('fs_expiry', key)
      if (!again) throw e
      return records.update<ExpiryData>('fs_expiry', again.id, data, o)
    }
  }

  /** Puts a file back on the default lifetime. */
  const clearExpiry = async (owner: string, path: string, actor?: Actor) => {
    const r = await records.getByKey<ExpiryData>('fs_expiry', expiryKey(owner, path))
    if (r) await dropRecord('fs_expiry', r.id, actor)
  }

  const expiresAtField = (s: StoredStat, recs: Map<string, Expiry> | null) =>
    recs && s.type === 'file' && isTmpPath(s.path) ? { expiresAt: new Date(expiryOf(s, recs.get(s.path))).toISOString() } : {}

  const entryOf = (s: StoredStat, prefix: string, recs: Map<string, Expiry> | null = null): DirEntry => ({
    name: basename(s.path),
    path: `${prefix}${s.path}`,
    type: s.type,
    ...(s.type === 'file'
      ? {
          size: s.size,
          mime: guessMime(s.path, 'utf8'),
          version: versionOf(s),
          updatedAt: new Date(s.mtimeMs).toISOString(),
          ...expiresAtField(s, recs),
        }
      : {}),
  })

  const sortEntries = (entries: DirEntry[]) =>
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))

  /** Owners (other than the reader) who share something that exists with the reader's contact. */
  const sharingOwners = async (reader: Reader) => {
    if (!reader.contactId) return []
    const owners = new Set<string>()
    for (const s of await api.sharedWith(reader.contactId)) {
      if (s.data.ownerEmployeeId === reader.employeeId || owners.has(s.data.ownerEmployeeId)) continue
      if (!(await isDangling(s))) owners.add(s.data.ownerEmployeeId)
    }
    return [...owners]
  }

  const list = async (reader: Reader, dir = '/'): Promise<DirEntry[]> => {
    const t = resolve(reader, dir)
    if (t.virtual)
      return sortEntries(
        (await sharingOwners(reader)).map((o) => ({ name: o, path: `${SHARED_DIR}/${o}`, type: 'dir' as const })),
      )
    let shares: Share[] = []
    if (t.shared) {
      shares = await sharesFor(t.owner, reader.contactId)
      // Listing is allowed inside a share and on the way down to one.
      const allowed = shares.some((s) => isWithin(s.data.path, t.path) || isWithin(t.path, s.data.path))
      if (!allowed) throw new DeniedError(`no read access to ${t.prefix}${t.path === '/' ? '' : t.path}`)
    }
    const here = await storage.stat(t.owner, t.path)
    if (!here) return []
    const recs = !t.readOnly && isWithin(TMP_DIR, t.path) ? await expiriesOf(t.owner) : null
    if (here.type === 'file') {
      if (t.shared && !permission(shares, here.path)) throw new DeniedError(`no read access to ${t.prefix}${t.path}`)
      return [entryOf(here, t.prefix, recs)]
    }
    const entries: DirEntry[] = []
    for (const child of await storage.list(t.owner, t.path)) {
      if (t.shared) {
        const inside = permission(shares, child.path) !== null
        // Directories on the way down to a deeper share.
        const onTheWay = child.type === 'dir' && shares.some((s) => isWithin(child.path, s.data.path))
        if (!inside && !onTheWay) continue
      }
      entries.push(entryOf(child, t.prefix, recs))
    }
    if (!t.shared && !t.readOnly && t.path === '/') {
      // An own directory can't be called `shared`: that name is where shares show up. Nor `skills`, with the tree on.
      const hidden = skillsOwner ? [SHARED_DIR, SKILLS_DIR] : [SHARED_DIR]
      for (let i = entries.length - 1; i >= 0; i--) if (hidden.includes(entries[i]!.path)) entries.splice(i, 1)
      if ((await sharingOwners(reader)).length) entries.push({ name: 'shared', path: SHARED_DIR, type: 'dir' })
      if (skillsOwner) entries.push({ name: 'skills', path: SKILLS_DIR, type: 'dir' })
    }
    return sortEntries(entries)
  }

  const concrete = (t: Target, what: string): Extract<Target, { virtual: false }> => {
    if (t.virtual) throw new ValidationError(`${SHARED_DIR} is a directory; ${what} a path under ${SHARED_DIR}/<owner>`)
    return t
  }

  const view = (
    owner: string,
    s: StoredStat,
    prefix: string,
    bytes: Uint8Array,
    encoding?: Encoding,
    expiry?: Expiry | null,
    expires = true,
  ): FileView => {
    const c = encoding === 'utf8' ? { content: new TextDecoder().decode(bytes), encoding } : encodeContent(bytes)
    return {
      id: `${owner}:${s.path}`,
      path: `${prefix}${s.path}`,
      ownerEmployeeId: owner,
      ownerPath: s.path,
      content: c.content,
      encoding: c.encoding,
      size: s.size,
      mime: guessMime(s.path, c.encoding),
      version: versionOf(s),
      updatedAt: new Date(s.mtimeMs).toISOString(),
      ...(expires && isTmpPath(s.path) ? { expiresAt: new Date(expiryOf(s, expiry)).toISOString() } : {}),
    }
  }

  const read = async (reader: Reader, path: string): Promise<FileView> => {
    const t = concrete(resolve(reader, path), 'read')
    await authorize(reader, t, 'read')
    const s = t.path === '/' ? null : await storage.stat(t.owner, t.path)
    if (!s) throw new NotFoundError('file', `${t.prefix}${t.path}${!t.prefix && isTmpPath(t.path) ? TMP_HINT : ''}`)
    if (s.type === 'dir') throw new ValidationError(`${t.prefix}${t.path} is a directory`)
    const bytes = await storage.read(t.owner, t.path)
    const expires = !t.readOnly
    const expiry =
      expires && isTmpPath(t.path) ? await records.getByKey<ExpiryData>('fs_expiry', expiryKey(t.owner, t.path)) : null
    return view(t.owner, { ...s, size: bytes.length }, t.prefix, bytes, undefined, expiry, expires)
  }

  const write = async (reader: Reader, path: string, content: string, opts: WriteFileOptions = {}): Promise<FileView> => {
    const t = concrete(resolve(reader, path), 'write')
    await authorize(reader, t, 'write')
    if (t.path === '/') throw new ValidationError('/ is a directory')
    const encoding = opts.encoding ?? 'utf8'
    const bytes = decodeContent(content, encoding)
    let ttl: number | undefined
    if (opts.expiresInMs !== undefined) {
      if (!isTmpPath(t.path))
        throw new ValidationError(
          `only files under ${TMP_DIR} expire; write to ${t.prefix}${TMP_DIR}/${basename(t.path)} for a file that should`,
        )
      const checked = checkTtl(opts.expiresInMs)
      if (typeof checked === 'string') throw new ValidationError(checked)
      ttl = checked
    }
    if (opts.expectedVersion !== undefined) {
      const cur = await storage.stat(t.owner, t.path)
      if (!cur && opts.expectedVersion > 0) throw new NotFoundError('file', `${t.prefix}${t.path}`)
      if (cur && versionOf(cur) !== opts.expectedVersion)
        throw new ConflictError(`${t.prefix}${t.path} changed since version ${opts.expectedVersion}`, { version: versionOf(cur) })
    }
    const s = await storage.write(t.owner, t.path, bytes)
    let expiry: Expiry | null = null
    if (ttl !== undefined) expiry = await setExpiry(t.owner, t.path, versionOf(s), clock.now() + ttl, opts.actor)
    else if (isTmpPath(t.path)) await clearExpiry(t.owner, t.path, opts.actor)
    changed({ ownerEmployeeId: t.owner, op: 'write', path: t.path, ...(opts.actor ? { actor: opts.actor } : {}) })
    return view(t.owner, s, t.prefix, bytes, encoding, expiry)
  }

  /** Grants of `owner` on `path` or anything under it. */
  const grantsUnder = async (owner: string, path: string) =>
    (await api.sharesOf(owner)).filter((s) => isWithin(path, s.data.path))

  const move = async (reader: Reader, from: string, to: string, opts: { overwrite?: boolean; actor?: Actor } = {}) => {
    const src = concrete(resolve(reader, from), 'move')
    const dst = concrete(resolve(reader, to), 'move to')
    if (src.readOnly || dst.readOnly) throw new DeniedError(SKILLS_READ_ONLY)
    if (src.owner !== dst.owner) throw new ValidationError("files can't be moved between filesystems")
    await authorize(reader, src, 'write')
    await authorize(reader, dst, 'write')
    if (src.path === '/' || dst.path === '/') throw new ValidationError("/ can't be moved")
    if (src.path === dst.path) return
    const touchesTmp = isWithin(TMP_DIR, src.path) || isWithin(TMP_DIR, dst.path)
    const before = touchesTmp ? await expiriesOf(src.owner, src.path) : new Map<string, Expiry>()
    await storage.move(src.owner, src.path, dst.path, opts.overwrite ? { overwrite: true } : {})
    const o = opts.actor ? { actor: opts.actor } : {}
    if (touchesTmp) await moveExpiries(src.owner, src.path, dst.path, before, opts.actor)
    // Grants follow what they grant.
    for (const g of await grantsUnder(src.owner, src.path)) {
      const path = `${dst.path}${g.data.path.slice(src.path.length)}`
      const key = shareKey(src.owner, path, g.data.withContactId)
      const clash = await records.getByKey<ShareData>('fs_share', key)
      if (clash && clash.id !== g.id) await records.delete('fs_share', clash.id, { cascade: true, ...o })
      await records.update<ShareData>('fs_share', g.id, { path }, { ...o, key })
    }
    changed({ ownerEmployeeId: src.owner, op: 'move', path: dst.path, from: src.path, ...o })
  }

  /**
   * Lifetimes follow a move. A file moved into `/tmp` from outside gets the default lifetime from now, not
   * from its (maybe old) modification time; one moved out of `/tmp` no longer expires.
   */
  const moveExpiries = async (owner: string, from: string, to: string, before: Map<string, Expiry>, actor?: Actor) => {
    for (const r of before.values()) await dropRecord('fs_expiry', r.id, actor)
    if (!isWithin(TMP_DIR, to)) return
    const now = clock.now()
    for (const f of await storage.walk(owner, to)) {
      if (!isTmpPath(f.path)) continue
      const old = `${from}${f.path.slice(to.length)}`
      const rec = before.get(old)
      if (rec && rec.data.version === versionOf(f))
        await setExpiry(owner, f.path, versionOf(f), Date.parse(rec.data.expiresAt), actor)
      else if (!isTmpPath(old)) await setExpiry(owner, f.path, versionOf(f), now + tmpTtlMs, actor)
      // A file moved over another: the replaced one's lifetime isn't this one's.
      else await clearExpiry(owner, f.path, actor)
    }
  }

  const del = async (reader: Reader, path: string, opts: { recursive?: boolean; actor?: Actor } = {}) => {
    const t = concrete(resolve(reader, path), 'delete')
    await authorize(reader, t, 'write')
    if (t.path === '/') throw new ValidationError("/ can't be deleted")
    try {
      await storage.delete(t.owner, t.path, opts.recursive ? { recursive: true } : {})
    } catch (e) {
      if (e instanceof NotFoundError) throw new NotFoundError('file', `${t.prefix}${t.path}`)
      if (e instanceof ValidationError)
        throw new ValidationError(`${t.prefix}${t.path} is a directory; pass recursive to delete it`)
      throw e
    }
    const o = opts.actor ? { actor: opts.actor } : {}
    for (const g of await grantsUnder(t.owner, t.path)) await records.delete('fs_share', g.id, { cascade: true, ...o })
    if (isWithin(TMP_DIR, t.path))
      for (const r of (await expiriesOf(t.owner, t.path)).values()) await dropRecord('fs_expiry', r.id, opts.actor)
    changed({ ownerEmployeeId: t.owner, op: 'delete', path: t.path, ...o })
  }

  /** Directories under `dir`, deepest first. Storage never lists links, so none is followed. */
  const dirsUnder = async (owner: string, dir: string): Promise<StoredStat[]> => {
    const out: StoredStat[] = []
    for (const c of await storage.list(owner, dir)) if (c.type === 'dir') out.push(...(await dirsUnder(owner, c.path)), c)
    return out
  }

  /** Counts each delete in `tally` as it happens, so a sweep that fails later still reports what it deleted. */
  const sweepOwner = async (owner: string, now: number, actor: Actor, tally: { deleted: number }): Promise<void> => {
    const top = await storage.stat(owner, TMP_DIR)
    const recs = await expiriesOf(owner)
    if (top?.type === 'dir') {
      for (const f of await storage.walk(owner, TMP_DIR)) {
        if (!isTmpPath(f.path) || now < expiryOf(f, recs.get(f.path))) continue
        // A write since the walk renews the file: delete only the version that expired.
        // Another sweep may have deleted it, and the last delete prunes /tmp itself.
        const cur = await storage.stat(owner, f.path).catch(() => null)
        if (cur?.type !== 'file' || versionOf(cur) !== versionOf(f)) continue
        try {
          await storage.delete(owner, f.path)
        } catch (e) {
          // Another sweep deleted it, or a link appeared on the way: neither is ours to delete.
          if (e instanceof NotFoundError || e instanceof DeniedError) continue
          logger?.warn('could not delete an expired file', { owner, path: f.path, err: errorMessage(e) })
          continue
        }
        // Deleted, so it counts, whatever its bookkeeping below meets: another sweep tidying the same grants or
        // lifetime at once must not end this sweep (it did, in CI, losing the count of the files it had deleted).
        tally.deleted++
        recs.delete(f.path)
        changed({ ownerEmployeeId: owner, op: 'delete', path: f.path, actor })
        try {
          for (const g of await grantsUnder(owner, f.path)) await dropRecord('fs_share', g.id, actor)
          const rec = (await expiriesOf(owner)).get(f.path)
          if (rec) await dropRecord('fs_expiry', rec.id, actor)
        } catch (e) {
          logger?.warn('could not tidy up after an expired file', { owner, path: f.path, err: errorMessage(e) })
        }
      }
      // Empty directories code left behind, once they are as old as a file would be. Deleting one
      // without `recursive` fails if anything was written into it meanwhile.
      // /tmp itself goes when its last file is deleted (here or by another sweep): nothing left to prune then.
      const dirs = await dirsUnder(owner, TMP_DIR).catch((e) => {
        if (e instanceof NotFoundError) return []
        throw e
      })
      for (const d of dirs) {
        if (now < Math.floor(d.mtimeMs) + tmpTtlMs) continue
        if ((await storage.list(owner, d.path).catch(() => [{}])).length) continue
        await storage.delete(owner, d.path).catch(() => undefined)
      }
    }
    // Lifetimes of files that are gone (deleted by code, or /tmp replaced by something else).
    for (const r of recs.values()) {
      const s = await storage.stat(owner, r.data.path).catch(() => null)
      if (s?.type !== 'file')
        await dropRecord('fs_expiry', r.id, actor).catch((e) =>
          // Another sweep dropping it at once (a conflict on Postgres): it's gone either way.
          logger?.warn('could not drop a lifetime', { owner, path: r.data.path, err: errorMessage(e) }),
        )
    }
  }

  const bind = (getReader: () => Promise<Reader>): FsView => ({
    list: async (dir) => list(await getReader(), dir),
    read: async (path) => read(await getReader(), path),
    write: async (path, content, opts) => write(await getReader(), path, content, opts),
    move: async (from, to, opts) => move(await getReader(), from, to, opts),
    delete: async (path, opts) => del(await getReader(), path, opts),
  })

  const api: FilesService = {
    storage,
    list: async (employeeId, dir) => list(await readerOf(employeeId), dir),
    read: async (employeeId, path) => read(await readerOf(employeeId), path),
    write: async (employeeId, path, content, opts) => write(await readerOf(employeeId), path, content, opts),
    move: async (employeeId, from, to, opts) => move(await readerOf(employeeId), from, to, opts),
    delete: async (employeeId, path, opts) => del(await readerOf(employeeId), path, opts),

    async share(owner, rawPath, withContactId, perm = 'read', opts = {}) {
      const path = employeePath(rawPath)
      if (isWithin(SHARED_DIR, path)) throw new ValidationError(`only your own files can be shared, not ${SHARED_DIR}`)
      if (skillsOwner && isWithin(SKILLS_DIR, path))
        throw new ValidationError(`${SKILLS_DIR} can't be shared: every employee reads it already`)
      if (!withContactId) throw new ValidationError('withContactId is required')
      if ((await resolveContact(owner)) === withContactId) throw new ValidationError("can't share with yourself")
      // A share of nothing would look like it worked and show the other side an empty folder.
      if (path !== '/' && !(await storage.stat(owner, path)))
        throw new NotFoundError('file', `${path}: not in your filesystem (fs.list shows what is)`)
      const data: ShareData = { ownerEmployeeId: owner, path, withContactId, permission: perm }
      const key = shareKey(owner, path, withContactId)
      const o = opts.actor ? { actor: opts.actor } : {}
      const existing = await records.getByKey<ShareData>('fs_share', key)
      if (existing) return records.update<ShareData>('fs_share', existing.id, { permission: perm }, o)
      try {
        return await records.create<ShareData>('fs_share', data, { ...o, key })
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e
        const again = await records.getByKey<ShareData>('fs_share', key)
        if (!again) throw e
        return records.update<ShareData>('fs_share', again.id, { permission: perm }, o)
      }
    },

    async unshare(owner, rawPath, withContactId, opts = {}) {
      const s = await records.getByKey<ShareData>('fs_share', shareKey(owner, employeePath(rawPath), withContactId))
      if (s) await records.delete('fs_share', s.id, { cascade: true, ...(opts.actor ? { actor: opts.actor } : {}) })
    },

    async sharedWith(contactId) {
      return (
        await records.query<ShareData>('fs_share', { where: { withContactId: contactId }, orderBy: { field: 'createdAt' } })
      ).items
    },

    async sharesOf(owner) {
      return (await records.query<ShareData>('fs_share', { where: { ownerEmployeeId: owner }, orderBy: { field: 'createdAt' } }))
        .items
    },

    isDangling,
    tmpTtlMs,

    async sweepTmp({ owners, now = clock.now(), actor = { type: 'system', id: 'files.tmp-sweep' } }) {
      const tally = { deleted: 0 }
      for (const owner of owners) {
        try {
          await sweepOwner(owner, now, actor, tally)
        } catch (e) {
          // One owner's trouble (a link where /tmp should be, a bad id) doesn't stop the others, and what was
          // deleted before it still counts (a sweep racing others lost its count in CI).
          logger?.warn('could not sweep expired files', { owner, err: errorMessage(e) })
        }
      }
      return { deleted: tally.deleted }
    },

    skillsOwner: skillsOwner ?? null,

    async moveOwnSkillsDirs({ owners, actor = { type: 'system', id: 'files.skills-tree' } }) {
      const moved: { owner: string; to: string }[] = []
      if (!skillsOwner) return { moved }
      for (const owner of owners) {
        if (owner === skillsOwner) continue
        try {
          const st = await storage.stat(owner, SKILLS_DIR)
          if (!st) continue
          let to = OWN_SKILLS_MOVED_TO
          for (let i = 2; await storage.stat(owner, to); i++) to = `${OWN_SKILLS_MOVED_TO}-${i}`
          await storage.move(owner, SKILLS_DIR, to)
          for (const g of await grantsUnder(owner, SKILLS_DIR)) {
            const path = `${to}${g.data.path.slice(SKILLS_DIR.length)}`
            await records.update<ShareData>(
              'fs_share',
              g.id,
              { path },
              { actor, key: shareKey(owner, path, g.data.withContactId) },
            )
          }
          changed({ ownerEmployeeId: owner, op: 'move', path: to, from: SKILLS_DIR, actor })
          logger?.info('moved an own skills directory out of the way of the skill tree', { owner, to })
          moved.push({ owner, to })
        } catch (e) {
          logger?.warn('could not move an own skills directory', { owner, err: errorMessage(e) })
        }
      }
      return { moved }
    },

    contactOf: resolveContact,
    notifyChanged: changed,
    forEmployee: (employeeId) => bind(() => readerOf(employeeId)),
    forContact: (contactId) => bind(async () => ({ employeeId: null, contactId })),
  }
  return api
}
