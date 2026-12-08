import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { errorMessage } from '@mp/core'
import { configFromEnv } from './env.ts'
import { DEFAULT_SCRUB_KINDS, formatScrubReport, scrubStoredSecrets } from './secrets-scrub.ts'
import { buildServices } from './services.ts'

const USAGE = `usage:
  npm run secrets:scrub -- --since <date> [--dry-run] [--yes] [--kinds event,message,run,session]

Finds keys people pasted into messages before the harness took them out (history entries, and records
of the given kinds with their revisions, changed since <date>), and reports how many it found per session
and kind, never the values. Without --dry-run it then asks, and replaces each with [secret: NAME — removed]
in place. The keys were exposed: rotate them.
`

const { values } = parseArgs({
  options: {
    since: { type: 'string' },
    'dry-run': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    kinds: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})
if (values.help || !values.since) {
  process.stderr.write(USAGE)
  process.exit(values.help ? 0 : 2)
}
if (Number.isNaN(new Date(values.since).getTime())) {
  process.stderr.write(`--since must be a date, e.g. 2026-11-01\n`)
  process.exit(2)
}
const kinds = values.kinds
  ? values.kinds
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
  : DEFAULT_SCRUB_KINDS

const config = configFromEnv()
const services = await buildServices({ ...config, LOG_LEVEL: 'warn' }, { stdlib: false })
let code = 0
try {
  const report = await scrubStoredSecrets(services.store, { since: values.since, kinds })
  process.stdout.write(`${formatScrubReport(report)}\n`)
  if (values['dry-run'] || !report.values) {
    if (report.values) process.stdout.write('Dry run: nothing changed.\n')
  } else {
    let go = !!values.yes
    if (!go) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      go = (await rl.question(`Replace ${report.values} value(s) with placeholders, in place? Type "yes": `)).trim() === 'yes'
      rl.close()
    }
    if (!go) process.stdout.write('Nothing changed.\n')
    else {
      const applied = await scrubStoredSecrets(services.store, { since: values.since, kinds, apply: true })
      process.stdout.write(`${formatScrubReport(applied)}\nRotate the keys: they were stored in plain text.\n`)
    }
  }
} catch (err) {
  process.stderr.write(`${errorMessage(err)}\n`)
  code = 1
} finally {
  await services.close()
}
process.exit(code)
