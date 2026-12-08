import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { invalidEntryPath } from '@mp/containers'
import { errorMessage } from '@mp/core'
import type { Services } from '../services.ts'

export interface AppBackupResult {
  app: string
  files: number
  bytes: number
  sqlite: number
  error?: string
}

/**
 * Copies each app's disk (/data) to `<dest>/<name>/` (docs/setup.md "Backing up apps"): every SQLite database through
 * SQLite's online backup, consistent even while the app writes, and every other file as it is, through a short-lived
 * helper container with the app's volume. The folder is replaced each time (keep older copies with the host's own
 * rotation), with a `manifest.json` of what was copied. One app failing doesn't stop the others.
 */
export async function backupApps(
  s: Pick<Services, 'apps' | 'clock' | 'logger'>,
  dest: string,
  opts: { names?: string[] } = {},
): Promise<AppBackupResult[]> {
  const out: AppBackupResult[] = []
  const root = resolve(dest)
  await mkdir(root, { recursive: true })
  for (const app of await s.apps.list()) {
    if (opts.names?.length && !opts.names.includes(app.data.name)) continue
    // Never deployed: nothing on its disk yet.
    if (!app.data.currentReleaseId) continue
    const dir = join(root, app.data.name)
    try {
      const entries = await s.apps.backup(app.id)
      await rm(dir, { recursive: true, force: true })
      await mkdir(dir, { recursive: true })
      let bytes = 0
      let files = 0
      for (const e of entries) {
        if (invalidEntryPath(e.path)) continue
        const target = join(dir, e.path)
        if (!target.startsWith(`${dir}/`)) continue
        if (e.type === 'dir') {
          await mkdir(target, { recursive: true })
          continue
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, e.content ?? new Uint8Array())
        bytes += e.content?.length ?? 0
        files++
      }
      const sqlite = entries.filter((e) => e.type === 'file' && e.content && isSqlite(e.content)).length
      await writeFile(
        join(dir, 'manifest.json'),
        `${JSON.stringify({ app: app.data.name, id: app.id, release: app.data.currentVersion, at: s.clock.iso(), files, bytes, sqlite }, null, 2)}\n`,
      )
      out.push({ app: app.data.name, files, bytes, sqlite })
    } catch (e) {
      s.logger.warn('app backup failed', { app: app.data.name, err: errorMessage(e) })
      out.push({ app: app.data.name, files: 0, bytes: 0, sqlite: 0, error: errorMessage(e) })
    }
  }
  return out
}

const SQLITE_HEADER = 'SQLite format 3\0'
const isSqlite = (b: Uint8Array) => b.length >= 16 && new TextDecoder().decode(b.subarray(0, 16)) === SQLITE_HEADER
