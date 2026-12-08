import type { KindSchema } from '@mp/core'
import type { StoredRecord } from '@mp/store'
import { isWithin } from './paths.ts'

/**
 * `/tmp` in every employee's filesystem is for files people need only briefly: scratch output, exports,
 * a CSV sent in a thread. Files under it expire `ttlMs` after their last modification (the default), or
 * at the time a write asked for (`expiresInMs`), and a sweep deletes them (`FilesService.sweepTmp`).
 */
export const TMP_DIR = '/tmp'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** How long a file under `/tmp` lives after its last modification, unless a write asked otherwise. */
export const DEFAULT_TMP_TTL_MS = 7 * DAY
/** The shortest and longest lifetime a write may ask for. */
export const MIN_TMP_TTL_MS = MINUTE
export const MAX_TMP_TTL_MS = 400 * DAY

/** Whether `path` (an owner path) is a file location that expires: strictly under `/tmp`. */
export const isTmpPath = (path: string) => path !== TMP_DIR && isWithin(TMP_DIR, path)

/**
 * A lifetime a write asked for, for one version of one file under `/tmp`. Files on the default lifetime
 * have none: their expiry is their modification time plus the TTL, read from the directory like
 * everything else about files. A record whose `version` isn't the file's current one (code rewrote the
 * file) no longer applies, so the file falls back to the default.
 */
export const expirySchema: KindSchema = {
  kind: 'fs_expiry',
  prefix: 'fex',
  description: "When a file under /tmp in an employee's filesystem expires, when a write asked for a lifetime of its own.",
  titleField: 'path',
  core: [
    { name: 'ownerEmployeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'path', type: 'string', required: true, description: 'A file under /tmp.' },
    {
      name: 'version',
      type: 'number',
      required: true,
      description: 'The file version (modification time in ms) it was set for.',
    },
    { name: 'expiresAt', type: 'timestamp', required: true },
  ],
}

export interface ExpiryData extends Record<string, unknown> {
  ownerEmployeeId: string
  path: string
  version: number
  expiresAt: string
}

export type Expiry = StoredRecord<ExpiryData>

export const expiryKey = (owner: string, path: string) => `${owner}:${path}`

/** Checks a lifetime a write asks for. Returns it, or throws a message for a `ValidationError`. */
export function checkTtl(ms: unknown): number | string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'expiresIn must be a duration'
  if (ms < MIN_TMP_TTL_MS) return 'a file must live at least a minute'
  if (ms > MAX_TMP_TTL_MS) return 'a file can live at most 400 days'
  return Math.round(ms)
}
