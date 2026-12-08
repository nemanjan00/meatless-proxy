import { ValidationError } from '@mp/core'
import { fail, ok, str, TOOL_TIMEOUT_GRACE_MS, type Kit } from '../kit.ts'

/** The longest wait of `time.sleep`, in seconds. */
export const MAX_SLEEP_S = 60

/** The timezone `time.now` uses when neither the call nor the company setting names one. */
export const DEFAULT_TIMEZONE = 'UTC'

export interface TimeNow {
  /** UTC, e.g. `2026-09-29T12:07:31.000Z`. */
  iso: string
  /** Wall-clock time in `timezone` with its offset, e.g. `2026-09-29T14:07:31+02:00`. */
  local: string
  timezone: string
  /** e.g. `Tuesday`, in `timezone`. */
  weekday: string
  /** Seconds since the epoch. */
  unix: number
}

/** A canonical IANA timezone name, or `ValidationError` for one `Intl` doesn't know. */
export function checkTimezone(tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone
  } catch {
    throw new ValidationError(
      `unknown timezone ${JSON.stringify(tz)}: use an IANA name, e.g. Europe/Belgrade or America/New_York`,
    )
  }
}

/** What time `ms` is in `timezone` (an IANA name). */
export function timeIn(ms: number, timezone: string): TimeNow {
  const tz = checkTimezone(timezone)
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'long',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  )
  const wall = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!)
  const offsetMin = Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000)
  const sign = offsetMin < 0 ? '-' : '+'
  const abs = Math.abs(offsetMin)
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
  return {
    iso: new Date(ms).toISOString(),
    local: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`,
    timezone: tz,
    weekday: parts.weekday!,
    unix: Math.floor(ms / 1000),
  }
}

export function registerTimeTools(kit: Kit): void {
  kit.tool(
    {
      name: 'time.now',
      description:
        "The current date and time, in the company's timezone or the one you name (IANA, e.g. Europe/Belgrade). Messages and events already carry the time they arrived; use this for the time now, or for another timezone.",
      effect: 'read',
      params: {
        properties: {
          timezone: { type: 'string', description: 'IANA timezone name, e.g. America/New_York. Default: the company timezone.' },
        },
      },
    },
    async (a) => {
      const tz = str(a.timezone) ?? (await kit.deps.defaultTimezone?.()) ?? DEFAULT_TIMEZONE
      return ok(timeIn(kit.deps.clock.now(), tz.trim()))
    },
  )

  kit.tool(
    {
      name: 'time.sleep',
      timeoutMs: MAX_SLEEP_S * 1000 + TOOL_TIMEOUT_GRACE_MS,
      description: `Wait a few seconds (at most ${MAX_SLEEP_S}) before going on, e.g. for a server to come up or a job to make progress. No environment needed: never start one (env.exec sleep) only to wait. To wait for runs or a reply, use sessions.wait; for later, schedule.create.`,
      effect: 'read',
      params: {
        properties: { seconds: { type: 'number', description: `How long, 0 < seconds <= ${MAX_SLEEP_S}.` } },
        required: ['seconds'],
      },
    },
    async (a, ctx) => {
      const seconds = Number(a.seconds)
      if (!(seconds > 0) || seconds > MAX_SLEEP_S)
        return fail(
          `seconds must be more than 0 and at most ${MAX_SLEEP_S}: for longer waits, sessions.wait (runs, a reply) or schedule.create`,
        )
      const started = Date.now()
      const finished = await new Promise<boolean>((done) => {
        if (ctx.signal.aborted) return done(false)
        const timer = setTimeout(() => {
          ctx.signal.removeEventListener('abort', stop)
          done(true)
        }, seconds * 1000)
        const stop = () => {
          clearTimeout(timer)
          done(false)
        }
        ctx.signal.addEventListener('abort', stop, { once: true })
      })
      if (!finished) return fail('the wait was stopped')
      return ok({ slept: Math.round((Date.now() - started) / 100) / 10 })
    },
  )
}
