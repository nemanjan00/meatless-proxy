import { createHash } from 'node:crypto'
import { NotFoundError } from '@mp/core'

/**
 * Where the skill tree is written, and where blobs are kept: the subset of `@mp/files`' `FileStorage` the
 * skills need (one tree per owner, owner paths like `/release-notes/SKILL.md`, atomic writes). The server passes
 * the files storage; tests pass `memoryStorage()`.
 */
export interface SkillTreeStorage {
  read(owner: string, path: string): Promise<Uint8Array>
  stat(owner: string, path: string): Promise<{ path: string; type: 'file' | 'dir'; size: number; mtimeMs: number } | null>
  write(owner: string, path: string, content: Uint8Array): Promise<{ path: string; size: number; mtimeMs: number }>
  walk(owner: string, dir?: string): Promise<{ path: string; type: 'file' | 'dir'; size: number; mtimeMs: number }[]>
  delete(owner: string, path: string, opts?: { recursive?: boolean }): Promise<void>
}

/**
 * Content-addressed bytes of skill files: installs store every file once by its sha-256, so a pack updated
 * upstream adds only what changed, and the same file in two skills is one blob. Records keep the sha.
 */
export interface SkillBlobStore {
  /** Stores bytes (once: an existing blob isn't written again) and returns its sha-256 (hex) and size. */
  put(bytes: Uint8Array): Promise<{ sha: string; size: number }>
  /** A blob's bytes. `NotFoundError` when it isn't there. */
  get(sha: string): Promise<Uint8Array>
}

export const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

const SHA_RE = /^[0-9a-f]{64}$/

/** Blobs in memory, for tests and services without storage. */
export function memorySkillBlobs(): SkillBlobStore {
  const blobs = new Map<string, Uint8Array>()
  return {
    async put(bytes) {
      const sha = sha256Hex(bytes)
      if (!blobs.has(sha)) blobs.set(sha, new Uint8Array(bytes))
      return { sha, size: bytes.byteLength }
    },
    async get(sha) {
      const b = blobs.get(sha)
      if (!b) throw new NotFoundError('skill blob', sha)
      return new Uint8Array(b)
    },
  }
}

/** The owner the server keeps skill blobs under in the files storage (never mounted or listed for employees). */
export const SKILL_BLOBS_OWNER = 'skills-blobs'

/** Blobs as files of one storage owner, at `/<first two hex>/<sha>`. */
export function storageSkillBlobs(storage: SkillTreeStorage, owner = SKILL_BLOBS_OWNER): SkillBlobStore {
  const pathOf = (sha: string) => {
    if (!SHA_RE.test(sha)) throw new NotFoundError('skill blob', sha)
    return `/${sha.slice(0, 2)}/${sha}`
  }
  return {
    async put(bytes) {
      const sha = sha256Hex(bytes)
      const path = pathOf(sha)
      const cur = await storage.stat(owner, path)
      if (cur?.type !== 'file' || cur.size !== bytes.byteLength) await storage.write(owner, path, bytes)
      return { sha, size: bytes.byteLength }
    },
    async get(sha) {
      try {
        return await storage.read(owner, pathOf(sha))
      } catch (e) {
        if (e instanceof NotFoundError) throw new NotFoundError('skill blob', sha)
        throw e
      }
    },
  }
}
