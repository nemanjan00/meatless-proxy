import { errorMessage, LimitError, type Logger, MpError, silentLogger, UnavailableError } from '@mp/core'

export const DEFAULT_BASE_URL = 'https://api.telegram.org'
/** The most a bot can download through the Bot API (getFile). */
export const TELEGRAM_FILE_MAX_BYTES = 20 * 1024 * 1024
/** The most a bot can upload as a document (sendDocument); photos are smaller (`TELEGRAM_PHOTO_MAX_BYTES`). */
export const TELEGRAM_UPLOAD_MAX_BYTES = 50 * 1024 * 1024
export const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024

/** How a Bot API call is retried. */
export interface RetryOptions {
  /** Attempts in total, first one included. Default 3. */
  attempts?: number
  /** Longest wait honoured between attempts; a longer `retry_after` fails at once with `UnavailableError`. Default 30 000 ms. */
  maxDelayMs?: number
  /** Base of the exponential backoff for 5xx and network errors. Default 500 ms. */
  baseDelayMs?: number
}

export interface TelegramClientOptions {
  /** The bot token (`123456:ABC…`). It's part of every URL, so it's redacted from every error and never logged. */
  token: string
  /** Default `https://api.telegram.org`. */
  baseUrl?: string
  fetch?: typeof fetch
  logger?: Logger
  retry?: RetryOptions
  /** Waits between retries. Default `setTimeout`; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>
}

export interface CallOptions {
  /**
   * The call changes something (sends, reacts, edits). Writes are retried only when Telegram
   * certainly didn't execute them (429 with `retry_after`), never after a 5xx or network error.
   */
  write?: boolean
  /** A multipart body (file uploads) instead of JSON. */
  form?: FormData
  signal?: AbortSignal
}

/** A thin Bot API client. */
export interface TelegramClient {
  /** Calls a Bot API method (`sendMessage`, …) and returns its `result`. Throws on `ok: false`. */
  call<T = any>(method: string, params?: Record<string, unknown>, opts?: CallOptions): Promise<T>
  /** Downloads a file by its `file_path` (from getFile), at most `maxBytes`. */
  download(filePath: string, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<Uint8Array>
  /** The bot's own user id: the number before the `:` of its token. */
  readonly botId: number | undefined
}

const withoutUndefined = (params: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null))

/** The bot id in a token (`<bot id>:<secret>`), or undefined when it isn't shaped like one. */
export function botIdOf(token: string): number | undefined {
  const m = /^(\d{1,20}):[A-Za-z0-9_-]+$/.exec(token.trim())
  return m ? Number(m[1]) : undefined
}

/**
 * Creates the Bot API client: POSTs JSON (or multipart for uploads) to
 * `{baseUrl}/bot<token>/<method>`, checks the `ok: false` convention, and retries
 * rate limits (429 with `parameters.retry_after`) and, for reads, 5xx and network
 * errors with exponential backoff.
 *
 * Errors: `UnavailableError` for retryable failures once retries are used up;
 * `MpError('integration_request')` with `details.status`, `details.error_code` and
 * `details.description` for the rest. The token never appears in a message.
 */
export function createTelegramClient(opts: TelegramClientOptions): TelegramClient {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const doFetch = opts.fetch ?? fetch
  const logger = opts.logger ?? silentLogger
  const attempts = Math.max(1, opts.retry?.attempts ?? 3)
  const maxDelayMs = opts.retry?.maxDelayMs ?? 30_000
  const baseDelayMs = opts.retry?.baseDelayMs ?? 500
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const token = opts.token
  const redact = (s: string) => (token ? s.split(token).join('[redacted]') : s)

  const call: TelegramClient['call'] = async (method, params = {}, callOpts = {}) => {
    const url = `${baseUrl}/bot${token}/${method}`
    const init = (): RequestInit => ({
      method: 'POST',
      ...(callOpts.form
        ? { body: callOpts.form }
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(withoutUndefined(params)) }),
      ...(callOpts.signal ? { signal: callOpts.signal } : {}),
    })
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= attempts
      /** Waits before the next attempt, or throws when there is none. */
      const retry = async (delayMs: number, reason: string, details: Record<string, unknown>) => {
        if (last || delayMs > maxDelayMs) {
          throw new UnavailableError(`telegram ${method}: ${reason}`, { method, attempts: attempt, ...details })
        }
        logger.warn('telegram call retried', { method, attempt, delayMs, reason })
        await sleep(delayMs)
      }
      const backoff = baseDelayMs * 2 ** (attempt - 1)

      let res: Response
      try {
        res = await doFetch(url, init())
      } catch (err) {
        // Node's fetch errors can carry the URL, and with it the token.
        const reason = redact(errorMessage(err))
        if (callOpts.write || callOpts.signal?.aborted)
          throw new UnavailableError(`telegram ${method}: request failed: ${reason}`, { method })
        await retry(backoff, `request failed: ${reason}`, {})
        continue
      }

      if (res.status >= 500) {
        await res.body?.cancel().catch(() => {})
        if (callOpts.write) throw new UnavailableError(`telegram ${method}: HTTP ${res.status}`, { method, status: res.status })
        await retry(backoff, `HTTP ${res.status}`, { status: res.status })
        continue
      }

      const text = await res.text()
      let data: { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: any } | undefined
      try {
        data = JSON.parse(text)
      } catch {
        data = undefined
      }
      if (!data || typeof data !== 'object') {
        throw new MpError('integration_request', `telegram ${method}: HTTP ${res.status}`, { method, status: res.status })
      }
      if (data.ok === true) return data.result as any
      const description = redact(typeof data.description === 'string' ? data.description : `HTTP ${res.status}`)
      const code = typeof data.error_code === 'number' ? data.error_code : res.status
      // Flood control: Telegram says how long to wait, and the call wasn't executed.
      if (code === 429) {
        const after = Number(data.parameters?.retry_after)
        const wait = Number.isFinite(after) ? after * 1000 : backoff
        await retry(wait, 'rate limited', { status: 429, retryAfterMs: wait })
        continue
      }
      throw new MpError('integration_request', `telegram ${method}: ${description}`, {
        method,
        status: res.status,
        error_code: code,
        description,
        ...(data.parameters?.migrate_to_chat_id !== undefined ? { migrate_to_chat_id: data.parameters.migrate_to_chat_id } : {}),
      })
    }
  }

  const download: TelegramClient['download'] = async (filePath, o = {}) => {
    if (!/^[\w./-]+$/.test(filePath) || filePath.includes('..'))
      throw new MpError('integration_request', `telegram: not a file path: ${filePath}`)
    const max = o.maxBytes ?? TELEGRAM_FILE_MAX_BYTES
    let res: Response
    try {
      res = await doFetch(`${baseUrl}/file/bot${token}/${filePath}`, {
        method: 'GET',
        redirect: 'error',
        ...(o.signal ? { signal: o.signal } : {}),
      })
    } catch (err) {
      throw new UnavailableError(`telegram file download failed: ${redact(errorMessage(err))}`)
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if (res.status >= 500) throw new UnavailableError(`telegram file download: HTTP ${res.status}`, { status: res.status })
      throw new MpError('integration_request', `telegram file download: HTTP ${res.status}`, { status: res.status })
    }
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => {})
      throw new LimitError(`the file is ${declared} bytes; the limit is ${max}`)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = res.body?.getReader()
    if (reader)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > max) {
          await reader.cancel().catch(() => {})
          throw new LimitError(`the file is larger than ${max} bytes`)
        }
        chunks.push(value)
      }
    const out = new Uint8Array(size)
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.byteLength
    }
    return out
  }

  return { call, download, botId: botIdOf(token) }
}

/** Telegram's description of an error from the client (`Bad Request: message to edit not found`), if any. */
export function telegramErrorDescription(err: unknown): string | undefined {
  if (err instanceof MpError && typeof err.details?.description === 'string') return err.details.description
  return undefined
}

/** Telegram's error code (400, 403, …) of an error from the client, if any. */
export function telegramErrorCode(err: unknown): number | undefined {
  if (err instanceof MpError && typeof err.details?.error_code === 'number') return err.details.error_code
  return undefined
}
