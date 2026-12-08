/**
 * A fake Telegram Bot API as a `fetch` function: `POST <base>/bot<token>/<method>` with Telegram's
 * `{ ok, result }` / `{ ok: false, error_code, description }` shapes, multipart uploads, and file
 * downloads at `<base>/file/bot<token>/<path>`. No network. Every call is recorded.
 */

export const TOKEN = '123456:TEST'
export const BOT_ID = 123456
export const BASE = 'https://telegram.test'

export interface FakeCall {
  method: string
  /** The token the URL carried, or null. */
  token: string | null
  body: Record<string, any>
  /** Multipart file fields: name, type and size. */
  files?: Record<string, { name: string; type: string; size: number }>
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; throws?: Error }

export interface FakeTelegram {
  fetch: typeof fetch
  calls: FakeCall[]
  /** The next call to a method answers this instead (queued, first in first out). */
  inject(method: string, reply: Reply): void
  /** Files by id: what getFile and the download serve. */
  files: Record<string, { path: string; bytes: Uint8Array }>
  /** Chats getChat knows. */
  chats: Record<string, Record<string, unknown>>
  reset(): void
}

export function fakeTelegram(opts: { username?: string; canReadAll?: boolean } = {}): FakeTelegram {
  const calls: FakeCall[] = []
  const queued = new Map<string, Reply[]>()
  const files: FakeTelegram['files'] = {}
  const chats: FakeTelegram['chats'] = {}
  let messageId = 100
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
  const ok = (result: unknown) => json({ ok: true, result })
  const bad = (code: number, description: string, parameters?: unknown) =>
    json({ ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) }, code)

  const chatOf = (id: unknown) => {
    const n = Number(id)
    return n > 0 ? { id: n, type: 'private', first_name: 'Ana' } : { id: n, type: 'supergroup', title: 'Ops' }
  }

  const fake: FakeTelegram = {
    calls,
    files,
    chats,
    inject(method, reply) {
      queued.set(method, [...(queued.get(method) ?? []), reply])
    },
    reset() {
      calls.length = 0
      queued.clear()
    },
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.origin !== BASE) throw new TypeError(`fetch failed: unexpected host ${url.host}`)
      const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
      if (file) {
        calls.push({ method: 'download', token: file[1]!, body: { path: file[2] } })
        if (file[1] !== TOKEN) return new Response('Unauthorized', { status: 401 })
        const f = Object.values(files).find((x) => x.path === file[2])
        return f
          ? new Response(Buffer.from(f.bytes), { status: 200, headers: { 'content-length': String(f.bytes.byteLength) } })
          : new Response('Not Found', { status: 404 })
      }
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname)
      if (!m) return new Response('Not Found', { status: 404 })
      const [, token, method] = m as unknown as [string, string, string]
      let body: Record<string, any> = {}
      let fileFields: FakeCall['files']
      if (init.body instanceof FormData) {
        fileFields = {}
        for (const [k, v] of init.body.entries()) {
          if (typeof v === 'string') body[k] = k === 'reply_parameters' ? JSON.parse(v) : v
          else fileFields[k] = { name: (v as File).name, type: v.type, size: v.size }
        }
      } else if (typeof init.body === 'string' && init.body) body = JSON.parse(init.body)
      calls.push({ method, token, body, ...(fileFields ? { files: fileFields } : {}) })
      const q = queued.get(method)
      const next = q?.shift()
      if (next) {
        if (next.throws) throw next.throws
        return json(next.body, next.status ?? 200, next.headers)
      }
      if (token !== TOKEN) return bad(401, 'Unauthorized')
      const sent = (extra: Record<string, unknown> = {}) => {
        const chat = chatOf(body.chat_id)
        const thread = body.message_thread_id !== undefined ? Number(body.message_thread_id) : undefined
        return ok({
          message_id: messageId++,
          date: 1_700_000_000,
          chat,
          from: { id: BOT_ID, is_bot: true, first_name: 'Meatless', username: opts.username ?? 'meatless_bot' },
          ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
          ...extra,
        })
      }
      switch (method) {
        case 'getMe':
          return ok({
            id: BOT_ID,
            is_bot: true,
            first_name: 'Meatless',
            username: opts.username ?? 'meatless_bot',
            can_join_groups: true,
            can_read_all_group_messages: opts.canReadAll ?? false,
          })
        case 'sendMessage':
          if (String(body.chat_id) === '404') return bad(400, 'Bad Request: chat not found')
          if (String(body.text ?? '').length > 4096) return bad(400, 'Bad Request: message is too long')
          if (body.parse_mode === 'HTML' && /<(?!\/?(b|i|s|u|a|code|pre|blockquote)\b)/.test(String(body.text)))
            return bad(400, "Bad Request: can't parse entities: unsupported start tag")
          return sent({ text: body.text })
        case 'sendPhoto':
        case 'sendDocument':
          return sent({ caption: body.caption })
        case 'editMessageText':
          return ok(true)
        case 'setMessageReaction':
          if (Array.isArray(body.reaction) && body.reaction[0]?.emoji === '🦜') return bad(400, 'Bad Request: REACTION_INVALID')
          return ok(true)
        case 'getChat': {
          const c = chats[String(body.chat_id)]
          return c ? ok(c) : bad(400, 'Bad Request: chat not found')
        }
        case 'getFile': {
          const f = files[String(body.file_id)]
          if (!f) return bad(400, 'Bad Request: invalid file_id')
          return ok({
            file_id: body.file_id,
            file_unique_id: `U${body.file_id}`,
            file_size: f.bytes.byteLength,
            file_path: f.path,
          })
        }
        case 'setWebhook':
          return ok(true)
        case 'getWebhookInfo':
          return ok({ url: '', pending_update_count: 0 })
        default:
          return bad(404, 'Not Found')
      }
    }) as typeof fetch,
  }
  return fake
}
