import type { LiveQuery, LiveQuerySource } from '../live.ts'

/** Made-up saved queries for the kit's preview: orders of three apps, a little different every time they are read. */
const APPS = ['shop', 'cafe', 'books']
const DAY = 86_400_000

const since = { name: 'since', type: 'datetime', default: 'now-30d' }
const app = { name: 'app', type: 'string', optional: true }
const PARAMS: Record<string, LiveQuery['params']> = {
  apps: [],
  totals: [since, app],
  by_day: [since, app],
  by_app: [since, app],
  orders: [since, app],
  broken: [],
}

const daysOf = (args: Record<string, unknown>) => {
  const m = /^now-(\d+)([hd])$/.exec(String(args.since ?? 'now-30d'))
  return m ? Math.max(1, Math.round(m[2] === 'h' ? Number(m[1]) / 24 : Number(m[1]))) : 30
}

const table = (columns: string[], rows: (string | number)[][]) => ({
  columns: columns.map((name) => ({ name })),
  rows,
  truncated: false,
})

let brokenRuns = 0

export const previewQueries: LiveQuerySource = {
  async get(_employeeId, name) {
    const params = PARAMS[name]
    if (!params) throw new Error(`no saved query ${name}`)
    return { name, revision: 1, database: 'preview', query: name, params }
  },
  check() {},
  async run(_employeeId, q, args) {
    await new Promise((r) => setTimeout(r, 150 + Math.random() * 400))
    const apps = args.app ? [String(args.app)] : APPS
    const days = daysOf(args)
    const dayRows = Array.from({ length: days }, (_, i) =>
      new Date(Date.now() - (days - i) * DAY).toISOString().slice(0, 10),
    ).flatMap((d, i) => apps.map((a) => [d, a, Math.round(40 + 25 * Math.sin(i / 3 + a.length) + Math.random() * 12)]))
    switch (q.name) {
      case 'apps':
        return table(
          ['app'],
          APPS.map((a) => [a]),
        )
      case 'totals':
        return table(
          ['orders', 'change', 'revenue', 'errors', 'load'],
          [
            [
              days * apps.length * 41,
              12,
              days * apps.length * 1234,
              Number((0.6 + Math.random() * 3).toFixed(2)),
              Math.round(40 + Math.random() * 30),
            ],
          ],
        )
      case 'by_day':
        return table(['day', 'app', 'orders'], dayRows)
      case 'by_app':
        return table(
          ['app', 'orders', 'revenue'],
          apps.map((a, i) => [a, days * (50 - i * 12), days * (1500 - i * 400)]),
        )
      case 'orders':
        return table(
          ['id', 'at', 'app', 'items', 'amount'],
          Array.from({ length: days * 8 }, (_, i) => [
            1000 + i,
            new Date(Date.now() - i * 3 * 3_600_000).toISOString(),
            apps[i % apps.length]!,
            1 + (i % 9),
            Math.round((1 + (i % 9)) * (8 + ((i * 37) % 11)) * 100) / 100,
          ]),
        )
      default:
        // Works when it is published, then fails.
        if (brokenRuns++) throw new Error('column "nope" does not exist')
        return table(['x', 'n'], [['a', 1]])
    }
  },
}
