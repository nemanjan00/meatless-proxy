import { createHmac } from 'node:crypto'

/** A fake of Meta's Graph API as a `fetch` function, for the calls the integration makes. No network. */

export const BASE = 'https://graph.test/v27.0'
export const TOKEN = 'EAA-test-token'
export const APP_SECRET = 'test-app-secret'
export const NUMBER_ID = '100000000000001'
export const ACCOUNT_ID = '200000000000002'
export const ANA_PHONE = '381600000001'
export const ANA_ID = 'RS.10000000000001'

export interface GraphCall {
  method: string
  path: string
  query: Record<string, string>
  body: any
  file?: { name: string; type: string; size: number }
  token: string | null
}

export function fakeGraph() {
  const calls: GraphCall[] = []
  const queue: { status: number; body: unknown }[] = []
  const files: Record<string, Uint8Array> = {}
  let sent = 0
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const doFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const headers = new Headers(init.headers)
    const token = headers.get('authorization')?.replace('Bearer ', '') ?? null
    const path = url.pathname.replace('/v27.0/', '')
    const call: GraphCall = {
      method: init.method ?? 'GET',
      path,
      query: Object.fromEntries(url.searchParams),
      body: undefined,
      token,
    }
    if (init.body instanceof FormData) {
      const f = init.body.get('file') as File
      call.body = { type: init.body.get('type'), messaging_product: init.body.get('messaging_product') }
      call.file = { name: f.name, type: f.type, size: f.size }
    } else if (init.body) call.body = JSON.parse(String(init.body))
    calls.push(call)
    const next = queue.shift()
    if (next) return json(next.status, next.body)
    if (token !== TOKEN) return json(401, { error: { code: 190, message: 'Invalid OAuth access token' } })
    if (url.host === 'files.test') return new Response('no')
    if (path.startsWith('files/')) return new Response(files[path.slice(6)] as Uint8Array<ArrayBuffer>)
    if (path === `${NUMBER_ID}/messages`)
      return json(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT${++sent}` }] })
    if (path === `${NUMBER_ID}/media`) return json(200, { id: '700' })
    if (path === `${ACCOUNT_ID}/message_templates`)
      return json(200, {
        data: [
          {
            name: 'lunch_reminder',
            language: 'en',
            status: 'APPROVED',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Hi {{1}}, lunch is at {{2}}.' }],
          },
          { name: 'draft', language: 'en', status: 'PENDING', components: [] },
        ],
      })
    if (files[path]) return json(200, { id: path, url: `${BASE}/files/${path}`, file_size: String(files[path]!.byteLength) })
    return json(400, { error: { code: 100, message: 'Unsupported get request' } })
  }) as typeof fetch
  return { calls, queue, files, fetch: doFetch }
}

/** A notification with messages (or statuses), signed as Meta signs it. */
export function notification(value: Record<string, unknown>, o: { numberId?: string; secret?: string } = {}) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: ACCOUNT_ID,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: o.numberId ?? NUMBER_ID },
              contacts: [{ profile: { name: 'Ana Lima' }, wa_id: ANA_PHONE, user_id: ANA_ID }],
              ...value,
            },
          },
        ],
      },
    ],
  })
  const signature = createHmac('sha256', o.secret ?? APP_SECRET)
    .update(body)
    .digest('hex')
  return { method: 'POST', headers: { 'x-hub-signature-256': `sha256=${signature}` }, body, query: {} as Record<string, string> }
}

export const text = (body: string, more: Record<string, unknown> = {}) => ({
  id: 'wamid.IN1',
  from: ANA_PHONE,
  from_user_id: ANA_ID,
  timestamp: '1790000000',
  type: 'text',
  text: { body },
  ...more,
})
