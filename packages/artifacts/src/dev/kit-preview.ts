import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { ArtifactRpc } from '@mp/api'
import { createEventBus, errorMessage } from '@mp/core'
import { createFiles, memoryStorage } from '@mp/files'
import { createRecords } from '@mp/records'
import { memoryStore } from '@mp/store'
import { createArtifacts } from '../artifacts.ts'
import { previewQueries } from './live-queries.ts'
import { kitAsset } from '../kit.ts'
import { prepareKit } from '../kit-build.ts'
import type { RuntimeCaller } from '../runtime.ts'
import { renderTemplatePage } from '../templates/index.ts'
import { BOARD_PRESENCE_TOPIC, BOARD_TOPIC } from '../whiteboard/hub.ts'

/**
 * `npm run kit:preview -w @mp/artifacts`: the artifact kit on its own, for working on it and checking it in a browser
 * (no harness, no database). It publishes a sheet, a deck, a Marp deck, a report with a big table and a whiteboard
 * into memory, serves their pages with the kit and the production CSP, and stands in for the harness's frame:
 * `/host/<id>?as=ana` frames a page and relays its runtime (the bridge), pushing whiteboard changes over SSE (or not,
 * with `&push=0`, so the page long-polls). Two browsers as `ana` and `bo` edit one board together.
 */

const PORT = Number(process.env.KIT_PREVIEW_PORT ?? 4790)
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals'

const records = createRecords({ store: memoryStore() })
const storage = memoryStorage()
const bus = createEventBus()
const arts = createArtifacts({
  records,
  storage,
  files: createFiles({ records, storage }),
  bus,
  boardOwner: async () => ({ name: 'Iris', handles: ['iris'] }),
  liveQueries: previewQueries,
})
const EMP = 'emp_preview'

const rows = Array.from({ length: 240 }, (_, i) => [
  `Order ${1000 + i}`,
  ['North', 'South', 'East', 'West'][i % 4]!,
  Math.round(((i * 37) % 900) + 100),
  `2026-0${(i % 9) + 1}-1${i % 9}`,
])

async function seed() {
  const out: Record<string, string> = {}
  const pub = async (key: string, input: Parameters<typeof arts.publish>[0]) => {
    out[key] = (await arts.publish(input)).artifact.id
  }
  await pub('sheet', {
    employeeId: EMP,
    title: 'Q3 budget',
    type: 'sheet',
    content: [
      ['Team', 'Budget', 'Spent', 'Left'],
      ['Design', 12000, 8400, '=B1-C1'],
      ['Platform', 30000, 31200, '=B2-C2'],
      ['Support', 9000, 4100, '=B3-C3'],
      ['Total', '=SUM(B1:B3)', '=SUM(C1:C3)', '=SUM(D1:D3)'],
    ],
    options: { editable: true },
  })
  await pub('slides', {
    employeeId: EMP,
    title: 'Launch plan',
    type: 'slides',
    content:
      '# Launch plan\n\nQ3 · the team\n\nNote: Open with the one number that matters.\n\n---\n\n## What ships\n\n- Sheets in a real spreadsheet\n- Decks you present\n- Boards you draw on together\n\nNote: Keep it short.\n\n---\n\n## Numbers\n\n| Week | Signups |\n|---|---|\n| 1 | 120 |\n| 2 | 260 |\n',
  })
  await pub('marp', {
    employeeId: EMP,
    title: 'Marp deck',
    type: 'slides',
    content:
      '---\nmarp: true\npaginate: true\n---\n\n<!-- _class: lead -->\n# A Marp deck\n\nIn the house style\n\n---\n\n## Directives work\n\n- `paginate`, `_class`, `header`\n- Notes from comments\n\n<!-- Say why Marp. -->\n',
  })
  await pub('report', {
    employeeId: EMP,
    title: 'Orders report',
    type: 'data',
    content: {
      stats: [{ label: 'Orders', value: rows.length, source: 'made-up' }],
      tables: [
        {
          title: 'All orders',
          columns: ['Order', 'Region', { key: 'Amount', label: 'Amount', type: 'number' }, 'Date'],
          rows,
          source: 'made-up',
        },
      ],
    },
  })
  await pub('dashboard', {
    employeeId: EMP,
    title: 'Shop live',
    type: 'data',
    content: {
      subtitle: 'Made-up orders, read when you look',
      refresh: 10,
      filters: [
        { name: 'since', type: 'period', default: 'now-30d' },
        { name: 'app', type: 'select', optionsFrom: 'apps' },
      ],
      panels: [
        { title: 'Orders', type: 'stat', query: 'totals', value: 'orders', delta: 'change' },
        { title: 'Revenue', type: 'stat', query: 'totals', value: 'revenue', format: 'currency:EUR' },
        {
          title: 'Error rate',
          type: 'gauge',
          query: 'totals',
          value: 'errors',
          max: 5,
          unit: '%',
          format: 'decimal:1',
          thresholds: [
            { value: 1, tone: 'warn' },
            { value: 3, tone: 'bad' },
          ],
        },
        { title: 'Load', type: 'gauge', query: 'totals', value: 'load' },
        { title: 'Orders per day', type: 'line', query: 'by_day', series: 'app', width: 8 },
        { title: 'By app', type: 'doughnut', query: 'by_app' },
        { title: 'Per day, stacked', type: 'stacked-bar', query: 'by_day', series: 'app' },
        { title: 'Revenue by app', type: 'hbar', query: 'by_app', y: 'revenue', format: 'currency:EUR' },
        { title: 'Size and price', type: 'scatter', query: 'orders', x: 'items', y: 'amount' },
        { title: 'Broken', type: 'bar', query: 'broken' },
        {
          title: 'Orders',
          type: 'table',
          query: 'orders',
          columns: ['id', 'at', 'app', 'items', { key: 'amount', format: 'currency:EUR' }],
        },
      ],
    },
  })
  await pub('board', {
    employeeId: EMP,
    title: 'Retro board',
    type: 'whiteboard',
    content: {
      ops: [
        { op: 'layout', style: 'flow', nodes: ['Plan', 'Build', 'Ship'], x: 0, y: 0, frame: 'Process' },
        { op: 'create', type: 'note', id: 'q', text: 'What went well?', x: 0, y: 420, color: 'light-green' },
      ],
    },
  })
  return out
}

const send = (
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Uint8Array,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers })
  res.end(body)
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })

const who = (url: URL): RuntimeCaller => {
  const as = (url.searchParams.get('as') ?? 'ana').replace(/\W/g, '').slice(0, 20) || 'ana'
  return { kind: 'contact', id: `con_${as}`, name: as[0]!.toUpperCase() + as.slice(1), manager: as === 'ana' }
}

/** The harness's frame, in small: the page in a sandbox, its bridge relayed here, whiteboard pushes over SSE. */
const hostPage = (id: string, entry: string, title: string, url: URL) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} (preview)</title>
<style>html,body{margin:0;height:100%;font:13px system-ui}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head>
<body><iframe id="f" src="/a/${id}/${entry}" sandbox="${SANDBOX}"></iframe>
<script>
const f = document.getElementById('f'), q = location.search, push = ${url.searchParams.get('push') === '0' ? 'false' : 'true'}
let es = null
const post = (m) => f.contentWindow.postMessage(Object.assign({ vegan: 1 }, m), '*')
addEventListener('message', async (e) => {
  if (e.source !== f.contentWindow) return
  const m = e.data
  if (!m || m.vegan !== 1 || typeof m.id !== 'string' || typeof m.op !== 'string' || m.op === 'hot.snapshot') return
  const r = await fetch('/rpc/${id}' + q, { method: 'POST', body: JSON.stringify({ op: m.op, args: m.args || {} }) })
  const b = await r.json()
  post(b.error ? { id: m.id, ok: false, error: b.error } : { id: m.id, ok: true, result: b.result })
  if (m.op === 'hello') post({ event: 'theme', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' })
  if (m.op === 'board.open' && push && !es) {
    es = new EventSource('/events/${id}' + q)
    es.onopen = () => post({ event: 'board.live', on: true })
    es.onmessage = (ev) => { const d = JSON.parse(ev.data); post({ event: 'board', topic: d.topic, payload: d.payload }) }
  }
})
</script></body></html>`

async function main() {
  await prepareKit({ info: (m) => console.log(m), warn: (m, f) => console.warn(m, f) })
  const ids = await seed()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    try {
      if (url.pathname === '/') {
        const links = Object.entries(ids)
          .map(([k, id]) => `<li>${k}: <a href="/host/${id}?as=ana">as Ana</a> · <a href="/host/${id}?as=bo">as Bo</a></li>`)
          .join('')
        return send(res, 200, 'text/html; charset=utf-8', `<!doctype html><h1>Kit preview</h1><ul>${links}</ul>`)
      }
      if (url.pathname === '/ids') return send(res, 200, 'application/json', JSON.stringify(ids))
      let m = /^\/host\/(art_\w+)$/.exec(url.pathname)
      if (m) {
        const a = await arts.require(m[1]!)
        return send(res, 200, 'text/html; charset=utf-8', hostPage(a.id, a.data.entry, a.data.title, url))
      }
      m = /^\/rpc\/(art_\w+)$/.exec(url.pathname)
      if (m && req.method === 'POST') {
        const a = await arts.require(m[1]!)
        const { op, args } = JSON.parse(await body(req)) as { op: string; args: Record<string, unknown> }
        try {
          const result = await arts.runtime.call(a, who(url), { op, args } as ArtifactRpc)
          return send(res, 200, 'application/json', JSON.stringify({ result: result ?? null }))
        } catch (e) {
          return send(
            res,
            200,
            'application/json',
            JSON.stringify({ error: { code: (e as { code?: string }).code ?? 'error', message: errorMessage(e) } }),
          )
        }
      }
      // The employee's whiteboard.apply, as it would come from its session: POST { ops }.
      m = /^\/employee\/(art_\w+)$/.exec(url.pathname)
      if (m && req.method === 'POST') {
        const a = await arts.require(m[1]!)
        const { ops } = JSON.parse(await body(req)) as { ops: unknown[] }
        const r = await arts.board.apply(a, { id: EMP, name: 'Iris' }, ops)
        return send(res, 200, 'application/json', JSON.stringify(r))
      }
      m = /^\/events\/(art_\w+)$/.exec(url.pathname)
      if (m) {
        const id = m[1]!
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        res.write(': hi\n\n')
        const offs = [BOARD_TOPIC, BOARD_PRESENCE_TOPIC].map((topic) =>
          bus.subscribe<{ artifactId: string }>(topic, (msg) => {
            if (msg.payload.artifactId === id) res.write(`data: ${JSON.stringify({ topic, payload: msg.payload })}\n\n`)
          }),
        )
        req.on('close', () => {
          for (const off of offs) off()
        })
        return
      }
      m = /^\/a\/(art_\w+)\/(.*)$/.exec(url.pathname)
      if (m) {
        const a = await arts.require(m[1]!)
        const rest = decodeURIComponent(m[2]!)
        const base = `http://${req.headers.host}/a/${a.id}/`
        if (rest.startsWith('_kit/')) {
          const asset = kitAsset(rest.slice(5))
          if (!asset) return send(res, 404, 'text/plain', 'not in the kit')
          return send(res, 200, asset.mime, asset.bytes, { 'access-control-allow-origin': '*' })
        }
        const v = await arts.version(a.id)
        const { bytes } = await arts.readFile(v, rest)
        if (rest !== v.data.entry) return send(res, 200, 'application/octet-stream', bytes)
        const html = renderTemplatePage(v.data.kind, new TextDecoder().decode(bytes), {
          title: v.data.title,
          kitBase: '_kit/',
          entryName: rest,
          version: v.data.version,
          date: v.data.createdAt,
          author: 'Iris',
          ...(a.data.capabilities ? { capabilities: a.data.capabilities } : {}),
          ...(process.env.TLDRAW_LICENSE_KEY ? { boardLicenseKey: process.env.TLDRAW_LICENSE_KEY } : {}),
        })
        const kit = `${base}_kit/`
        const csp = [
          "default-src 'none'",
          `script-src ${kit} 'wasm-unsafe-eval'`,
          `style-src ${kit} 'unsafe-inline'`,
          `img-src ${base} data: blob:`,
          `font-src ${kit} data:`,
          `media-src ${base} data: blob:`,
          `connect-src ${base}`,
          'worker-src blob:',
          "frame-src 'none'",
          "object-src 'none'",
          "form-action 'none'",
          "base-uri 'none'",
          `sandbox ${SANDBOX}`,
        ].join('; ')
        return send(res, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': csp })
      }
      send(res, 404, 'text/plain', 'not found')
    } catch (e) {
      send(res, 500, 'text/plain', errorMessage(e))
    }
  })
  server.listen(PORT, () => console.log(`kit preview on http://localhost:${PORT}/`))
}

void main()
