import { errorMessage, LimitError, type Logger, MpError, silentLogger, UnavailableError } from '@mp/core'

/** The Graph API with the version the calls here are written for. */
export const DEFAULT_BASE_URL = 'https://graph.facebook.com/v27.0'
/** The most the harness downloads of a file someone sent (WhatsApp allows 100 MB). */
export const WHATSAPP_FILE_MAX_BYTES = 50 * 1024 * 1024
/** The most WhatsApp takes of a document. Images, audio and video are smaller (tools.ts). */
export const WHATSAPP_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

export interface RetryOptions {
  /** Attempts in total, first one included. Default 3. */
  attempts?: number
  /** Base of the exponential backoff. Default 1000 ms. */
  baseDelayMs?: number
}

export interface WhatsAppClientOptions {
  /** A permanent system user token. Sent as a header, redacted from every error, never logged. */
  token: string
  baseUrl?: string
  fetch?: typeof fetch
  logger?: Logger
  retry?: RetryOptions
  /** Waits between retries. Default `setTimeout`; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>
}

export interface CallOptions {
  method?: 'GET' | 'POST'
  query?: Record<string, string>
  body?: unknown
  form?: FormData
  signal?: AbortSignal
}

/** A thin Graph API client. */
export interface WhatsAppClient {
  /**
   * Calls the Graph API at `path`. Everything but a GET changes something: it is retried only when Meta certainly
   * didn't do it (a rate limit), never after a 5xx or a network error.
   */
  call<T = any>(path: string, opts?: CallOptions): Promise<T>
  /** Downloads a file from the address the Graph API gave for it. */
  download(url: string, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<Uint8Array>
}

/** Rate limits: the app's, the account's, the number's, and messages to one person in a short time. */
const RATE_CODES = new Set([4, 80007, 130429, 131056])
/** Where Meta serves files. The token goes with the download, so it goes nowhere else. */
const FILE_HOST_RE = /(^|\.)(fbsbx\.com|facebook\.com|fbcdn\.net|whatsapp\.net)$/

export function createWhatsAppClient(opts: WhatsAppClientOptions): WhatsAppClient {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const doFetch = opts.fetch ?? fetch
  const logger = opts.logger ?? silentLogger
  const attempts = Math.max(1, opts.retry?.attempts ?? 3)
  const baseDelayMs = opts.retry?.baseDelayMs ?? 1000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const authorization = `Bearer ${opts.token}`
  const redact = (s: string) => (opts.token ? s.split(opts.token).join('[redacted]') : s)

  const call: WhatsAppClient['call'] = async (path, o = {}) => {
    const method = o.method ?? 'GET'
    const write = method !== 'GET'
    // Without ids: they are the business's, and paths end up in logs.
    const what = `whatsapp ${method} ${path.replace(/\d{5,}/g, '…')}`
    const url = `${baseUrl}/${path.replace(/^\/+/, '')}${o.query ? `?${new URLSearchParams(o.query)}` : ''}`
    for (let attempt = 1; ; attempt++) {
      const again = async (reason: string, details: Record<string, unknown>) => {
        if (attempt >= attempts) throw new UnavailableError(`${what}: ${reason}`, { attempts: attempt, ...details })
        const delayMs = baseDelayMs * 2 ** (attempt - 1)
        logger.warn('whatsapp call retried', { attempt, delayMs, reason })
        await sleep(delayMs)
      }
      let res: Response
      try {
        res = await doFetch(url, {
          method,
          headers: { authorization, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(o.form ? { body: o.form } : o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
        })
      } catch (err) {
        const reason = `request failed: ${redact(errorMessage(err))}`
        if (write || o.signal?.aborted) throw new UnavailableError(`${what}: ${reason}`)
        await again(reason, {})
        continue
      }
      const text = await res.text()
      let data: any
      try {
        data = text ? JSON.parse(text) : undefined
      } catch {
        data = undefined
      }
      const error = data?.error as
        | { code?: number; message?: string; error_data?: { details?: string }; is_transient?: boolean }
        | undefined
      if (res.ok && !error && data !== undefined) return data
      const code = typeof error?.code === 'number' ? error.code : undefined
      if (code !== undefined && RATE_CODES.has(code)) {
        await again('rate limited', { code })
        continue
      }
      if (res.status >= 500 || (!error && res.ok)) {
        if (write) throw new UnavailableError(`${what}: HTTP ${res.status}`, { status: res.status })
        await again(`HTTP ${res.status}`, { status: res.status })
        continue
      }
      const said = redact([error?.message, error?.error_data?.details].filter(Boolean).join(': ') || `HTTP ${res.status}`)
      throw new MpError('integration_request', `${what}: ${said}`, {
        status: res.status,
        ...(code !== undefined ? { code } : {}),
      })
    }
  }

  const download: WhatsAppClient['download'] = async (address, o = {}) => {
    const max = o.maxBytes ?? WHATSAPP_FILE_MAX_BYTES
    let url: URL
    try {
      url = new URL(address)
    } catch {
      throw new MpError('integration_request', 'whatsapp: the file has no usable address')
    }
    if (url.origin !== new URL(baseUrl).origin && !(url.protocol === 'https:' && FILE_HOST_RE.test(url.hostname)))
      throw new MpError('integration_request', `whatsapp: a file at an unexpected host: ${url.hostname}`)
    let res: Response
    try {
      res = await doFetch(url.href, {
        headers: { authorization },
        redirect: 'error',
        ...(o.signal ? { signal: o.signal } : {}),
      })
    } catch (err) {
      throw new UnavailableError(`whatsapp file download failed: ${redact(errorMessage(err))}`)
    }
    const tooLarge = () => new LimitError(`the file is larger than ${Math.round(max / 1024 / 1024)} MB`)
    if (!res.ok || Number(res.headers.get('content-length')) > max) {
      await res.body?.cancel().catch(() => {})
      if (res.ok) throw tooLarge()
      if (res.status >= 500) throw new UnavailableError(`whatsapp file download: HTTP ${res.status}`, { status: res.status })
      throw new MpError('integration_request', `whatsapp file download: HTTP ${res.status}`, { status: res.status })
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > max) throw tooLarge()
      chunks.push(chunk)
    }
    return new Uint8Array(Buffer.concat(chunks))
  }

  return { call, download }
}

/** Meta's error code (131047, 190, …) of an error from the client, if any. */
export const whatsappErrorCode = (err: unknown): number | undefined =>
  err instanceof MpError && typeof err.details?.code === 'number' ? err.details.code : undefined
