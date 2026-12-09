import {
  type Clock,
  type KindSchema,
  ValidationError,
  errorMessage,
  isMpError,
  silentLogger,
  systemClock,
  type Logger,
} from '@mp/core'
import { type FileStorage, sha256Hex } from '@mp/files'
import type { Records } from '@mp/records'
import type { StoredRecord } from '@mp/store'
import type { Shot } from './capture.ts'

/**
 * Thumbnails of what people open by link (artifacts, apps): one `thumbnail` record per subject (key
 * `<kind>:<id>`), holding the newest version asked for and what happened to it, and the newest image that worked,
 * whose bytes are on the files volume under the owner `thumbnails` (`/<kind>/<id>/<version>.webp`). A newer version's
 * capture replaces the image only once it worked, so a subject keeps showing its last good picture meanwhile.
 */

/**
 * How pictures are taken now. Bumped when that changes for the better (2: waiting for the page to be drawn; 3: the
 * page at the origin its CSP names, so https deployments get the kit's styles, scripts and images): pictures
 * taken by an older one are taken again, once, by the hourly sweep. Records without it are 1.
 */
export const THUMBNAIL_CAPTURE_VERSION = 3

/** The storage owner of every thumbnail's bytes. */
export const THUMBNAILS_OWNER = 'thumbnails'

export type ThumbnailSubjectKind = 'artifact' | 'app'
export interface ThumbnailSubject {
  kind: ThumbnailSubjectKind
  id: string
}

/** The image a subject shows. */
export interface ThumbnailImage {
  version: number
  at: string
  bytes: number
  mime: string
  sha256: string
  width: number
  height: number
}

export interface ThumbnailData extends Record<string, unknown> {
  subjectKind: ThumbnailSubjectKind
  subjectId: string
  /** The newest version a capture was asked for. */
  version: number
  /** What happened to it: being captured (`claimedBy` since `claimedAt`), done, or not (`error`). */
  status: 'pending' | 'ready' | 'failed'
  /** The way it was (or is being) captured (`THUMBNAIL_CAPTURE_VERSION`); missing: 1. */
  capture?: number
  claimedBy?: string
  claimedAt?: string
  error?: string
  /** The newest image that worked (possibly an older version's). */
  image?: ThumbnailImage
  updatedAt: string
}
export type Thumbnail = StoredRecord<ThumbnailData>

export const thumbnailSchema: KindSchema = {
  kind: 'thumbnail',
  prefix: 'thb',
  description: "A picture of an artifact's or an app's page for the galleries: its state, and where its bytes are.",
  core: [
    { name: 'subjectKind', type: 'enum', values: ['artifact', 'app'], required: true },
    { name: 'subjectId', type: 'string', required: true },
    { name: 'version', type: 'number', required: true },
    { name: 'status', type: 'enum', values: ['pending', 'ready', 'failed'], required: true },
    { name: 'capture', type: 'number' },
    { name: 'claimedBy', type: 'string' },
    { name: 'claimedAt', type: 'timestamp' },
    { name: 'error', type: 'text' },
    { name: 'image', type: 'json', description: '{ version, at, bytes, mime, sha256, width, height }' },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export interface ClaimOptions {
  /** Who captures (this instance). */
  by: string
  /** Only when the subject has no image yet (an app that woke up). */
  onlyIfMissing?: boolean
}

export interface Thumbnails {
  get(s: ThumbnailSubject): Promise<Thumbnail | null>
  /** The records of many subjects of one kind, by subject id. */
  many(kind: ThumbnailSubjectKind, ids: string[]): Promise<Map<string, Thumbnail>>
  /**
   * Claims the capture of `version` of a subject: true when the caller should capture it now. False when that version
   * (or a newer one) was captured already (by the current `THUMBNAIL_CAPTURE_VERSION`: an older picture is taken again), failed less than `retryFailedMs` ago, when another capture of it is under
   * way and not stale, or with `onlyIfMissing` when the subject has an image. Idempotent per version, across instances
   * (compare-and-swap).
   */
  claim(s: ThumbnailSubject, version: number, o: ClaimOptions): Promise<boolean>
  /** Keeps a capture of `version`: its bytes, and the image the subject shows when it is newer than the one it had. */
  save(s: ThumbnailSubject, version: number, shot: Shot): Promise<Thumbnail>
  /** Marks the capture of `version` failed (the subject keeps the image it had, or its drawn placeholder). */
  fail(s: ThumbnailSubject, version: number, error: string): Promise<void>
  /** The image a subject shows, or null. */
  read(s: ThumbnailSubject): Promise<{ bytes: Uint8Array; image: ThumbnailImage } | null>
  /** Forgets a subject (it was deleted): its record and its bytes. */
  drop(s: ThumbnailSubject): Promise<void>
}

export interface ThumbnailsDeps {
  records: Records
  storage: FileStorage
  clock?: Clock
  logger?: Logger
  /** A claim older than this is taken over (its instance died). Default 2 minutes. */
  claimStaleMs?: number
  /** A version whose capture failed may be tried again after this long. Default 6 hours. */
  retryFailedMs?: number
}

const keyOf = (s: ThumbnailSubject) => `${s.kind}:${s.id}`
const dirOf = (s: ThumbnailSubject) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(s.id) || (s.kind !== 'artifact' && s.kind !== 'app'))
    throw new ValidationError(`not a thumbnail subject: ${s.kind}:${s.id}`)
  return `/${s.kind}/${s.id}`
}
const extOf = (mime: string) => (mime === 'image/png' ? 'png' : 'webp')
const fileOf = (s: ThumbnailSubject, img: Pick<ThumbnailImage, 'version' | 'mime'>) =>
  `${dirOf(s)}/${img.version}.${extOf(img.mime)}`

/** Defines the `thumbnail` kind (idempotent). */
export function defineThumbnailKind(records: Records) {
  if (!records.kinds.has(thumbnailSchema.kind)) records.kinds.define(thumbnailSchema)
}

export function createThumbnails(deps: ThumbnailsDeps): Thumbnails {
  const { records, storage } = deps
  const clock = deps.clock ?? systemClock
  const log = deps.logger ?? silentLogger
  const staleMs = deps.claimStaleMs ?? 2 * 60_000
  const retryMs = deps.retryFailedMs ?? 6 * 3600_000
  defineThumbnailKind(records)

  const get = (s: ThumbnailSubject) => records.getByKey<ThumbnailData>('thumbnail', keyOf(s))

  /** Replaces the record's data with `fn`'s (compare-and-swap, retried); null changes nothing. */
  async function put(s: ThumbnailSubject, fn: (d: ThumbnailData | null) => ThumbnailData | null): Promise<Thumbnail | null> {
    for (let attempt = 0; ; attempt++) {
      const cur = await get(s)
      const next = fn(cur ? structuredClone(cur.data) : null)
      if (!next) return cur
      try {
        if (!cur) return await records.create<ThumbnailData>('thumbnail', next, { key: keyOf(s) })
        return await records.update<ThumbnailData>('thumbnail', cur.id, next, { replace: true, expectedVersion: cur.version })
      } catch (e) {
        if (!isMpError(e, 'conflict') || attempt >= 8) throw e
      }
    }
  }

  const base = (s: ThumbnailSubject, version: number): ThumbnailData => ({
    subjectKind: s.kind,
    subjectId: s.id,
    version,
    status: 'pending',
    updatedAt: clock.iso(),
  })

  return {
    get,

    async many(kind, ids) {
      const out = new Map<string, Thumbnail>()
      const uniq = [...new Set(ids)]
      for (let i = 0; i < uniq.length; i += 200) {
        const page = await records.query<ThumbnailData>('thumbnail', {
          where: [
            { field: 'subjectKind', op: 'eq', value: kind },
            { field: 'subjectId', op: 'in', value: uniq.slice(i, i + 200) },
          ],
          limit: 200,
        })
        for (const t of page.items) out.set(t.data.subjectId, t)
      }
      return out
    },

    async claim(s, version, o) {
      if (!Number.isInteger(version) || version < 1) return false
      const cur = await get(s)
      const d = cur?.data
      if (d) {
        const current = (d.capture ?? 1) >= THUMBNAIL_CAPTURE_VERSION
        if (o.onlyIfMissing && d.image && current) return false
        if (d.version > version) return false
        if (d.version === version) {
          if (d.status === 'ready' && current) return false
          if (d.status === 'failed' && clock.now() - Date.parse(d.updatedAt) < retryMs) return false
          if (d.status === 'pending' && d.claimedAt && clock.now() - Date.parse(d.claimedAt) < staleMs) return false
        }
      }
      const next: ThumbnailData = {
        ...(d ?? base(s, version)),
        version,
        status: 'pending',
        capture: THUMBNAIL_CAPTURE_VERSION,
        claimedBy: o.by,
        claimedAt: clock.iso(),
        updatedAt: clock.iso(),
      }
      delete next.error
      try {
        if (!cur) await records.create<ThumbnailData>('thumbnail', next, { key: keyOf(s) })
        else await records.update<ThumbnailData>('thumbnail', cur.id, next, { replace: true, expectedVersion: cur.version })
        return true
      } catch (e) {
        // Someone else claimed it first (or created the record): theirs.
        if (isMpError(e, 'conflict')) return false
        throw e
      }
    },

    async save(s, version, shot) {
      const image: ThumbnailImage = {
        version,
        at: clock.iso(),
        bytes: shot.bytes.length,
        mime: shot.mime,
        sha256: sha256Hex(shot.bytes),
        width: shot.width,
        height: shot.height,
      }
      await storage.write(THUMBNAILS_OWNER, fileOf(s, image), shot.bytes)
      let replaced: ThumbnailImage | undefined
      let kept = false
      const out = await put(s, (d) => {
        const next = d ?? base(s, version)
        replaced = undefined
        kept = false
        if (next.version === version) {
          next.status = 'ready'
          delete next.error
          delete next.claimedBy
          delete next.claimedAt
        }
        if (!next.image || next.image.version <= version) {
          if (next.image && next.image.version !== version) replaced = next.image
          next.image = image
          kept = true
        }
        next.updatedAt = clock.iso()
        return next
      })
      const drop = async (img: ThumbnailImage) =>
        storage.delete(THUMBNAILS_OWNER, fileOf(s, img)).catch((e) => {
          if (!isMpError(e, 'not_found'))
            log.warn('could not remove an old thumbnail', { subject: keyOf(s), err: errorMessage(e) })
        })
      if (replaced) await drop(replaced)
      // A newer version's image landed first: this one isn't shown, so its bytes go.
      if (!kept) await drop(image)
      return out!
    },

    async fail(s, version, error) {
      await put(s, (d) => {
        const next = d ?? base(s, version)
        if (next.version !== version) return null
        next.status = 'failed'
        next.error = error.slice(0, 500)
        delete next.claimedBy
        delete next.claimedAt
        next.updatedAt = clock.iso()
        return next
      })
    },

    async read(s) {
      const t = await get(s)
      const img = t?.data.image
      if (!img) return null
      try {
        return { bytes: await storage.read(THUMBNAILS_OWNER, fileOf(s, img)), image: img }
      } catch (e) {
        if (isMpError(e, 'not_found')) return null
        throw e
      }
    },

    async drop(s) {
      const t = await get(s)
      if (t) await records.delete('thumbnail', t.id).catch((e) => !isMpError(e, 'not_found') && Promise.reject(e))
      await storage.delete(THUMBNAILS_OWNER, dirOf(s), { recursive: true }).catch((e) => {
        if (!isMpError(e, 'not_found')) log.warn('could not remove thumbnails', { subject: keyOf(s), err: errorMessage(e) })
      })
    },
  }
}
