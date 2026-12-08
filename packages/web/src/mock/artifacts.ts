import {
  ApiRequestError,
  type ArtifactAccessSummary,
  type ArtifactDetail,
  type ArtifactSharingInput,
  type ArtifactsApi,
  type ArtifactVersionItem,
} from '@mp/api'
import { CHN, CON, EMP, SES, mockId } from './data.ts'

/** What the artifacts mock borrows from the mock API. */
export interface MockArtifactsHelpers {
  delay<T>(v: T): Promise<T>
  me: { id: string; name: string }
  /** A contact's or channel's name. */
  nameOf(kind: 'contact' | 'channel' | 'employee', id: string): string | undefined
}

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals'
const HOUR = 3_600_000

/** A made-up dashboard page with an inline SVG bar chart: what the frame shows in mock mode. */
function dashboard(title: string, version: number): string {
  const bars = [42, 55, 38, 61, 70, 66, 81].map((v, i) => ({ v: v + version * 3, x: 40 + i * 70, label: `W${i + 1}` }))
  const svg = bars
    .map(
      (b) =>
        `<rect x="${b.x}" y="${220 - b.v * 2}" width="44" height="${b.v * 2}" rx="4" fill="#5e6ad2"/><text x="${b.x + 22}" y="240" text-anchor="middle">${b.label}</text><text x="${b.x + 22}" y="${212 - b.v * 2}" text-anchor="middle" class="v">${b.v}</text>`,
    )
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#fff;color:#282a30;padding:28px}
h1{font-size:22px;margin:0 0 4px}.meta{color:#6f6e77;margin-bottom:20px}
.kpis{display:flex;gap:12px;margin-bottom:24px}.kpi{border:1px solid #e9e8ea;border-radius:10px;padding:12px 16px;min-width:140px}
.kpi b{display:block;font-size:22px}svg text{font-size:12px;fill:#6f6e77}svg text.v{fill:#282a30;font-weight:600}
table{border-collapse:collapse;margin-top:16px}td,th{border:1px solid #e9e8ea;padding:6px 10px;text-align:left}th{background:#f4f2f4}
</style></head><body><h1>${title}</h1><div class="meta">Version ${version} · made-up numbers for the demo</div>
<div class="kpis"><div class="kpi">Tickets closed<b>${413 + version * 12}</b></div><div class="kpi">Median reply<b>14 min</b></div><div class="kpi">Refunds<b>23</b></div></div>
<svg width="560" height="250" role="img" aria-label="Tickets per week">${svg}</svg>
<table><tr><th>Team</th><th>Open</th><th>Closed</th></tr><tr><td>Billing</td><td>12</td><td>148</td></tr><tr><td>Platform</td><td>7</td><td>96</td></tr></table>
<script>document.querySelectorAll('rect').forEach(function(r){r.addEventListener('mouseenter',function(){r.setAttribute('fill','#828fff')});r.addEventListener('mouseleave',function(){r.setAttribute('fill','#5e6ad2')})})</script>
</body></html>`
}

interface Row {
  detail: ArtifactDetail
  sharing: ArtifactSharingInput
}

/** Artifacts in the mock: a dashboard with versions, a Markdown report and a CSV export, by made-up employees. */
export function createMockArtifactsApi(h: MockArtifactsHelpers): ArtifactsApi {
  const now = Date.now()
  const iso = (ago: number) => new Date(now - ago).toISOString()
  const versions = (n: number, entry: string, files: [string, number, string][], ago: number): ArtifactVersionItem[] =>
    Array.from({ length: n }, (_, i) => ({
      version: n - i,
      title: '',
      entry,
      size: files.reduce((s, f) => s + f[1], 0),
      files: files.map(([path, size, mime]) => ({ path, size, mime, sha256: '0'.repeat(64) })),
      sessionId: SES.billingIntake,
      createdAt: iso(ago + i * 26 * HOUR),
    }))

  const access = (r: Row): ArtifactAccessSummary => {
    const s = r.sharing
    if (r.detail.public.approvedAt)
      return { level: 'public', people: s.contacts.length, channels: s.channels.length, label: 'Anyone with the link' }
    if (s.company)
      return { level: 'company', people: s.contacts.length, channels: s.channels.length, label: 'Everyone signed in' }
    if (!s.contacts.length && !s.channels.length)
      return { level: 'private', people: 0, channels: 0, label: `${r.detail.requesterName ?? 'Admins'} and admins` }
    const parts = [
      ...(s.contacts.length ? [s.contacts.length === 1 ? '1 person' : `${s.contacts.length} people`] : []),
      ...s.channels.map((c) => h.nameOf('channel', c) ?? '#channel'),
    ]
    return {
      level: 'shared',
      people: s.contacts.length,
      channels: s.channels.length,
      label: `${r.detail.requesterName}, ${parts.join(', ')}`,
    }
  }

  const make = (o: {
    n: string | number
    title: string
    description: string
    kind: ArtifactDetail['kind']
    owner: string
    versions: ArtifactVersionItem[]
    sharing: ArtifactSharingInput
    ago: number
  }): Row => {
    const id = mockId('art', o.n)
    const v = o.versions[0]!
    const detail: ArtifactDetail = {
      id,
      title: o.title,
      description: o.description,
      kind: o.kind,
      ownerEmployeeId: o.owner,
      ownerName: h.nameOf('employee', o.owner) ?? 'Billing Bot',
      version: v.version,
      entry: v.entry,
      size: v.size,
      files: v.files.length,
      sessionId: SES.billingIntake,
      requesterId: h.me.id,
      requesterName: h.me.name,
      createdAt: iso(o.ago + (o.versions.length - 1) * 26 * HOUR),
      updatedAt: iso(o.ago),
      access: { level: 'private', people: 0, channels: 0, label: '' },
      link: `/a/${id}`,
      versions: o.versions.map((x) => ({ ...x, title: o.title })),
      sharing: { contacts: [], channels: [], company: false },
      public: { enabled: true },
      history: [],
      canManage: true,
      canApprovePublic: true,
      viewable: true,
    }
    const row = { detail, sharing: o.sharing }
    sync(row)
    return row
  }
  const sync = (r: Row) => {
    r.detail.sharing = {
      contacts: r.sharing.contacts.map((id) => ({ id, name: h.nameOf('contact', id) ?? id })),
      channels: r.sharing.channels.map((id) => ({ id, name: h.nameOf('channel', id) ?? id })),
      company: r.sharing.company,
    }
    r.detail.access = access(r)
  }

  const rows: Row[] = [
    make({
      n: 1,
      title: 'Support dashboard, week 41',
      description: 'Tickets closed per week, median first reply and refunds, by team.',
      kind: 'html',
      owner: EMP.billing,
      versions: versions(
        3,
        'index.html',
        [
          ['index.html', 4120, 'text/html; charset=utf-8'],
          ['data.csv', 912, 'text/csv; charset=utf-8'],
        ],
        2 * HOUR,
      ),
      sharing: { contacts: [], channels: [CHN.billing], company: false },
      ago: 2 * HOUR,
    }),
    make({
      n: 2,
      title: 'Refund policy review',
      description: 'What changed in the refund rules this quarter, and the open questions.',
      kind: 'markdown',
      owner: EMP.billing,
      versions: versions(1, 'index.md', [['index.md', 2304, 'text/markdown; charset=utf-8']], 30 * HOUR),
      sharing: { contacts: [], channels: [], company: true },
      ago: 30 * HOUR,
    }),
    make({
      n: 3,
      title: 'Failed deploys export',
      description: 'Every failed deploy since August, as a table.',
      kind: 'file',
      owner: EMP.infra,
      versions: versions(1, 'deploys.csv', [['deploys.csv', 18_400, 'text/csv; charset=utf-8']], 4 * 24 * HOUR),
      sharing: { contacts: [CON.bob], channels: [], company: false },
      ago: 4 * 24 * HOUR,
    }),
  ]
  const find = (id: string) => {
    const r = rows.find((x) => x.detail.id === id)
    if (!r) throw new ApiRequestError(404, 'not_found', `artifact ${id} not found`)
    return r
  }
  const copy = (r: Row): ArtifactDetail => structuredClone(r.detail)
  const summary = (r: Row) => {
    const {
      versions: _v,
      sharing: _s,
      public: _p,
      history: _h,
      canManage: _c,
      canApprovePublic: _a,
      viewable: _w,
      ...rest
    } = copy(r)
    return rest
  }
  const record = (r: Row, action: ArtifactDetail['history'][number]['action'], target?: { kind: string; id: string }) =>
    r.detail.history.push({
      action,
      ...(target ? { target: { ...target, name: h.nameOf(target.kind as 'contact', target.id) ?? target.id } } : {}),
      by: { kind: 'contact', id: h.me.id, name: h.me.name },
      at: new Date().toISOString(),
    })

  return {
    async listArtifacts(q = {}) {
      return h.delay(
        rows
          .filter(
            (r) =>
              (!q.sessionId || r.detail.sessionId === q.sessionId) &&
              (!q.employeeId || r.detail.ownerEmployeeId === q.employeeId) &&
              (!q.q || r.detail.title.toLowerCase().includes(q.q.toLowerCase())),
          )
          .map(summary),
      )
    },
    async artifact(id) {
      return h.delay(copy(find(id)))
    },
    async openArtifact(id, body = {}) {
      const r = find(id)
      const v = body.version ?? r.detail.version
      // The mock has no artifact origin: the frame gets the page itself (still sandboxed, no same-origin).
      const html =
        r.detail.kind === 'html'
          ? dashboard(r.detail.title, v)
          : dashboard(r.detail.title, v).replace(/<script>.*<\/script>/s, '')
      return h.delay({
        url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
        origin: 'null',
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        sandbox: SANDBOX,
      })
    },
    async shareArtifact(id, body) {
      const r = find(id)
      for (const c of body.contacts) if (!r.sharing.contacts.includes(c)) record(r, 'share', { kind: 'contact', id: c })
      for (const c of body.channels) if (!r.sharing.channels.includes(c)) record(r, 'share', { kind: 'channel', id: c })
      for (const c of r.sharing.contacts) if (!body.contacts.includes(c)) record(r, 'unshare', { kind: 'contact', id: c })
      for (const c of r.sharing.channels) if (!body.channels.includes(c)) record(r, 'unshare', { kind: 'channel', id: c })
      if (body.company !== r.sharing.company) record(r, body.company ? 'company' : 'uncompany')
      r.sharing = { contacts: [...body.contacts], channels: [...body.channels], company: body.company }
      sync(r)
      return h.delay(copy(r))
    },
    async artifactPublic(id, action) {
      const r = find(id)
      const at = new Date().toISOString()
      if (action === 'request') {
        r.detail.public = { ...r.detail.public, requestedAt: at }
        record(r, 'public_requested')
      } else if (action === 'approve') {
        r.detail.public = { ...r.detail.public, approvedAt: at, url: `https://artifacts.preview.example.com/p/${id}/` }
        record(r, 'public_approved')
      } else {
        r.detail.public = { enabled: true }
        record(r, 'public_revoked')
      }
      sync(r)
      return h.delay(copy(r))
    },
    async deleteArtifact(id) {
      const i = rows.findIndex((x) => x.detail.id === id)
      if (i < 0) throw new ApiRequestError(404, 'not_found', `artifact ${id} not found`)
      rows.splice(i, 1)
      return h.delay(undefined)
    },
  }
}
