import { type Clock, errorMessage, type Logger } from '@mp/core'
import type { Directory } from '@mp/directory'
import type { SlackIntegration } from '@mp/integration-slack'
import type { IntegrationInstance } from './instances.ts'

/** How long a Slack channel's member list is trusted before it's read again (docs/spec.md: at most 5 minutes). */
export const SLACK_MEMBERS_TTL_MS = 5 * 60_000
/** How long a channel that couldn't be listed (the bot isn't in it, no such channel) is remembered as such. */
const MISS_TTL_MS = 60_000
/** Most channels whose members are cached at once. */
const CACHE_MAX = 500
/** A Slack conversation id a link can be shared with: a public or private channel, or a group DM. */
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,}$/

/**
 * Who is in a Slack channel, for the `slack_channel` audience of preview shares and artifacts: a link shared with
 * a channel opens for whoever is a member of it **now** (checked at open time, cached at most 5 minutes), so
 * someone who leaves the channel loses access with it.
 */
export interface SlackMembership {
  /**
   * Whether a contact is a member of a Slack channel: one of their Slack handles is in the channel's members, as
   * the employee's bot (the one that shared it) lists them. False when the channel can't be listed.
   */
  isMember(contactId: string, channelId: string, employeeId?: string): Promise<boolean>
  /** Forgets cached member lists (one channel, or all). */
  forget(channelId?: string): void
}

export interface SlackMembershipDeps {
  directory: Pick<Directory, 'contacts'>
  /** The Slack instance of an employee (its bot lists the members), or the deployment-wide one. */
  instanceFor(employeeId: string | undefined): Promise<IntegrationInstance>
  clock: Clock
  logger: Logger
  ttlMs?: number
}

export function createSlackMembership(deps: SlackMembershipDeps): SlackMembership {
  const ttl = deps.ttlMs ?? SLACK_MEMBERS_TTL_MS
  const cache = new Map<string, { members: Set<string> | null; until: number }>()
  const inflight = new Map<string, Promise<Set<string> | null>>()

  const membersOf = (channelId: string, employeeId: string | undefined): Promise<Set<string> | null> => {
    const key = `${employeeId ?? '*'}:${channelId}`
    const hit = cache.get(key)
    if (hit && hit.until > deps.clock.now()) return Promise.resolve(hit.members)
    const running = inflight.get(key)
    if (running) return running
    const p = (async () => {
      let members: Set<string> | null = null
      try {
        const instance = await deps.instanceFor(employeeId)
        if (instance.hasToken) {
          const listed = await (instance.integration as SlackIntegration).channelMembers(channelId)
          members = listed ? new Set(listed.members) : null
        }
      } catch (err) {
        deps.logger.debug('slack channel members not read', { channelId, err: errorMessage(err) })
      }
      cache.delete(key)
      cache.set(key, { members, until: deps.clock.now() + (members ? ttl : Math.min(ttl, MISS_TTL_MS)) })
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string)
      return members
    })().finally(() => inflight.delete(key))
    inflight.set(key, p)
    return p
  }

  return {
    async isMember(contactId, channelId, employeeId) {
      if (!SLACK_CHANNEL_ID.test(channelId)) return false
      const contact = await deps.directory.contacts.get(contactId).catch(() => null)
      const ids = (contact?.data.handles ?? []).filter((h) => h.system === 'slack').map((h) => h.id)
      if (!ids.length) return false
      const members = await membersOf(channelId, employeeId)
      return !!members && ids.some((id) => members.has(id))
    },
    forget(channelId) {
      if (!channelId) return cache.clear()
      for (const k of cache.keys()) if (k.endsWith(`:${channelId}`)) cache.delete(k)
    },
  }
}

/**
 * Whether a contact may open something shared with a Slack channel as a member of it (the `slack_channel`
 * audience): for preview shares, artifacts and anything else that offers that audience. False without Slack.
 */
export async function mayOpenAsSlackChannelMember(
  s: { integrations: { slackMembership: SlackMembership | null } | null },
  contactId: string,
  channelId: string,
  employeeId?: string,
): Promise<boolean> {
  const m = s.integrations?.slackMembership
  return m ? m.isMember(contactId, channelId, employeeId) : false
}
