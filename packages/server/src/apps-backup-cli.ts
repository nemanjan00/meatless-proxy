import { parseArgs } from 'node:util'
import { errorMessage } from '@mp/core'
import { backupApps } from './apps/backup.ts'
import { configFromEnv } from './env.ts'
import { buildServices } from './services.ts'

/**
 * Backs up every app's disk: `npm run apps:backup -- --out <dir> [--app <name>]...` (docs/setup.md "Backing up
 * apps"). Each app goes to `<dir>/<name>/`, SQLite databases through the online backup. Exits 1 when any app failed.
 */
const { values } = parseArgs({ options: { out: { type: 'string' }, app: { type: 'string', multiple: true } } })
if (!values.out) {
  process.stderr.write('usage: npm run apps:backup -- --out <dir> [--app <name>]...\n')
  process.exit(2)
}
const config = configFromEnv()
const services = await buildServices({ ...config, LOG_LEVEL: 'warn' }, { stdlib: false })
try {
  const r = await backupApps(services, values.out, values.app?.length ? { names: values.app } : {})
  for (const x of r)
    process.stdout.write(
      x.error ? `${x.app}: failed: ${x.error}\n` : `${x.app}: ${x.files} files, ${x.bytes} bytes (${x.sqlite} SQLite)\n`,
    )
  if (r.some((x) => x.error)) process.exitCode = 1
} catch (e) {
  process.stderr.write(`apps backup failed: ${errorMessage(e)}\n`)
  process.exitCode = 1
} finally {
  await services.close()
}
