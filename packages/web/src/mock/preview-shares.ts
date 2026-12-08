import {
  type ApiRecord,
  ApiRequestError,
  type PreviewShare,
  type PreviewShareCreate,
  type PreviewSharesApi,
  type SessionData,
  type SessionPreview,
} from '@mp/api'
import { mockId } from './data.ts'

/** What the shares mock borrows from the mock API. */
export interface MockShareHelpers {
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  previewOf(s: ApiRecord<SessionData>): SessionPreview
  now(): number
  me: { id: string; name: string }
  /** Whether the signed-in mock person is an admin. */
  admin(): Promise<boolean>
}

const HOUR = 3_600_000
const MAX_MS = 30 * 24 * HOUR
/** The mock deployment allows public shares (they still need approval unless an admin shares). */
const PUBLIC_SHARES = true
const UNITS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  minutes: 60_000,
  h: HOUR,
  hours: HOUR,
  d: 24 * HOUR,
  days: 24 * HOUR,
}

const ttl = (v: string | undefined, def: number): number => {
  if (!v) return def
  const m = /^\s*(\d+)\s*([a-z]+)\s*$/i.exec(v)
  const unit = m ? UNITS[m[2]!.toLowerCase()] : undefined
  if (!m || !unit) throw new ApiRequestError(422, 'validation', `can't read ${JSON.stringify(v)} as a duration`)
  const ms = Number(m[1]) * unit
  if (ms > MAX_MS) throw new ApiRequestError(422, 'validation', 'a share lives at most 30 days')
  return ms
}

/** Shares of a port, kept in memory: the Preview tab's list and Settings → Shares. */
export function createMockPreviewSharesApi(h: MockShareHelpers): PreviewSharesApi {
  let n = 0
  const shares: PreviewShare[] = []
  const status = (x: PreviewShare): PreviewShare['status'] => {
    if (x.revokedAt) return 'revoked'
    if (x.endedAt) return 'ended'
    if (Date.parse(x.expiresAt) <= h.now()) return 'expired'
    if (x.audience === 'public' && !x.approvedAt) return 'pending'
    return 'active'
  }
  const fresh = (x: PreviewShare): PreviewShare => ({ ...x, status: status(x) })
  const find = (id: string) => {
    const x = shares.find((s) => s.id === id)
    if (!x) throw new ApiRequestError(404, 'not_found', 'share not found')
    return x
  }

  return {
    sessionShares: (sessionId) => h.delay(shares.filter((s) => s.sessionId === sessionId).map(fresh)),
    async createShare(sessionId, body: PreviewShareCreate) {
      const s = h.get<SessionData>('session', sessionId)
      if (!s) throw new ApiRequestError(404, 'not_found', 'session not found')
      const p = h.previewOf(s)
      if (!p.envId || !p.ports.includes(body.port))
        throw new ApiRequestError(422, 'validation', `port ${body.port} is not exposed`)
      const audience = body.audience ?? 'session'
      if (audience === 'people' && !body.people?.length)
        throw new ApiRequestError(422, 'validation', 'people must list the contact ids it is for')
      const id = mockId('psh', `S${++n}`)
      const at = new Date(h.now()).toISOString()
      const by = `contact:${h.me.id}`
      const share: PreviewShare = {
        id,
        sessionId,
        envId: p.envId,
        port: body.port,
        employeeId: s.data.employeeId,
        audience,
        ...(body.people?.length ? { people: body.people } : {}),
        status: 'active',
        url: `${location.origin}/p/${id}`,
        ...(audience === 'public'
          ? { publicUrl: `${location.origin}/p/${id}?key=mock-${n}` }
          : { previewUrl: `http://${p.envId}-${body.port}.preview.example.com/` }),
        ...(audience === 'people'
          ? {
              personal: (body.people ?? []).map((contactId) => ({
                contactId,
                name: h.get<{ name: string }>('contact', contactId)?.data.name ?? contactId,
                url: `http://${p.envId}-${body.port}.preview.example.com/__mp_preview/s/${id}.${contactId}.mock`,
              })),
            }
          : {}),
        createdBy: by,
        createdAt: at,
        expiresAt: new Date(h.now() + ttl(body.expiresIn, audience === 'people' ? 7 * 24 * HOUR : 24 * HOUR)).toISOString(),
        ...(audience === 'public' && (await h.admin()) ? { approvedAt: at, approvedBy: by } : {}),
        accessCount: 0,
        accesses: [],
      }
      shares.unshift(share)
      return h.delay(fresh(share))
    },
    async revokeShare(id) {
      const x = find(id)
      if (!x.revokedAt) Object.assign(x, { revokedAt: new Date(h.now()).toISOString(), revokedBy: `contact:${h.me.id}` })
      return h.delay(fresh(x))
    },
    async revokeSharePerson(id, contactId) {
      const x = find(id)
      const p = x.personal?.find((y) => y.contactId === contactId)
      if (!p) throw new ApiRequestError(404, 'not_found', 'not on the share')
      p.revokedAt ??= new Date(h.now()).toISOString()
      delete p.url
      return h.delay(fresh(x))
    },
    async approveShare(id) {
      if (!(await h.admin())) throw new ApiRequestError(403, 'denied', 'only admins approve public shares')
      const x = find(id)
      if (status(x) !== 'pending') throw new ApiRequestError(409, 'conflict', `the share is ${status(x)}`)
      Object.assign(x, { approvedAt: new Date(h.now()).toISOString(), approvedBy: `contact:${h.me.id}` })
      return h.delay(fresh(x))
    },
    async allShares() {
      if (!(await h.admin())) throw new ApiRequestError(403, 'denied', 'only admins see every share')
      return h.delay({ publicShares: PUBLIC_SHARES, shares: shares.map(fresh) })
    },
  }
}
