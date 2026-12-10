import type * as Api from '@mp/api'
import { parseSkillPlace } from '@mp/api'
import { errorMessage } from '@mp/core'
import type { Services } from '../services.ts'

/**
 * Where channel skills can apply (docs/spec.md "Channel skills"): the places people talk in, with their names, for
 * the Skills page's channel chooser and for "for #channel" marks. Harness channels come from chat; Slack and
 * Telegram channels from the events seen lately, the channels employees watch, and the places skills already have.
 */

/** How many recent events of each integration are read for the channels in them. */
const RECENT_EVENTS = 1000
const SLACK_SOURCE = 'integration:slack'
/** How many unnamed Slack channels one listing asks Slack about. */
const MAX_NAME_LOOKUPS = 30
const TELEGRAM_SOURCE = 'integration:telegram'

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

/** A place's name (without `#`), when known: a harness channel's, or Slack's for a Slack channel. */
export function skillPlaceNamer(s: Pick<Services, 'chat' | 'integrations' | 'logger'>) {
  return async (place: string): Promise<string | undefined> => {
    const p = parseSkillPlace(place)
    if (!p) return undefined
    if (p.integration === 'chat') {
      const c = await s.chat.getChannel(p.channel)
      return c && !c.data.dm ? c.data.name : undefined
    }
    if (p.integration === 'slack' && s.integrations?.specs.slack) {
      try {
        const inst = await s.integrations.instanceFor('slack')
        const slack = inst.hasToken ? (inst.integration as { channelName?: (id: string) => Promise<string | undefined> }) : null
        return (await slack?.channelName?.(p.channel)) ?? undefined
      } catch (err) {
        s.logger.debug('could not name a Slack channel', { place, err: errorMessage(err) })
        return undefined
      }
    }
    return undefined
  }
}

/** Every place known here, harness channels first, then by integration and name. */
export async function knownSkillChannels(s: Services): Promise<Api.SkillChannel[]> {
  const out = new Map<string, Api.SkillChannel>()
  const add = (place: string, name?: string) => {
    const p = parseSkillPlace(place)
    if (!p) return
    const prev = out.get(place)
    if (prev?.name) return
    out.set(place, { place, integration: p.integration, channel: p.channel, ...(name ? { name: name.replace(/^#/, '') } : {}) })
  }
  for (const c of await s.chat.listChannels({ archived: false })) if (!c.data.dm) add(`chat:${c.id}`, c.data.name)

  const recent = async (source: string) =>
    (
      await s.records.query<{ payload?: Record<string, unknown>; subject?: { system: string; id: string } }>('event', {
        where: { source },
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: RECENT_EVENTS,
      })
    ).items
  for (const e of await recent(SLACK_SOURCE)) {
    const p = e.data.payload ?? {}
    const channel = str(p.channel) ?? (e.data.subject?.system === 'slack' ? e.data.subject.id.split('/')[0] : undefined)
    // DMs aren't channels a skill is for.
    if (!channel || channel.startsWith('D') || p.channel_type === 'im') continue
    add(`slack:${channel}`, str(p.channel_name))
  }
  for (const e of await recent(TELEGRAM_SOURCE)) {
    const p = e.data.payload ?? {}
    if (p.chat_type === 'private' || (typeof p.chat_id !== 'number' && typeof p.chat_id !== 'string')) continue
    add(`telegram:${p.chat_id}`, str(p.chat_title))
  }
  for (const e of (await s.directory.employees.list({ limit: 10_000 })).items)
    for (const w of (e.data.watch as Api.WatchedChannel[] | undefined) ?? [])
      if (w.source === 'slack' && /^[A-Z0-9]{2,30}$/.test(w.channel)) add(`slack:${w.channel}`)
  for (const k of await s.skills.list({ scope: { type: 'channel' } })) if (k.data.scope.place) add(k.data.scope.place)

  // Slack channels seen without a name: ask Slack (cached there), a few at most per call.
  const name = skillPlaceNamer(s)
  let asked = 0
  for (const c of out.values()) {
    if (c.name || c.integration !== 'slack' || asked++ >= MAX_NAME_LOOKUPS) continue
    const n = await name(c.place)
    if (n) c.name = n
  }
  const order = { chat: 0, slack: 1, telegram: 2 }
  return [...out.values()].sort(
    (a, b) =>
      order[a.integration] - order[b.integration] ||
      (a.name ?? `~${a.channel}`).localeCompare(b.name ?? `~${b.channel}`) ||
      a.channel.localeCompare(b.channel),
  )
}
