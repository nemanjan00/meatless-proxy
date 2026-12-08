import type * as Api from '@mp/api'
import type { Session } from '@mp/sessions'
import type { Services } from '../services.ts'
import type { Principal } from './guard.ts'
import { ChatVisibility, markOf } from './visibility.ts'

/** How many sessions `GET /api/shared` lists, newest first. */
const MAX_SESSIONS = 50

/**
 * The sessions shared with a person: private work from DMs they're in (docs/spec.md "Guests"). These are
 * exactly the sessions a guest may open; anyone else gets the same list, their own DMs' work.
 */
export async function sharedSessions(
  s: Pick<Services, 'records' | 'chat' | 'store' | 'sessions' | 'directory'>,
  p: Pick<Principal, 'contactId'>,
): Promise<Api.SharedSession[]> {
  const vis = new ChatVisibility(s)
  const page = await s.records.query<Session['data']>('session', {
    where: [{ field: 'private', op: 'exists', value: true }],
    orderBy: { field: 'updatedAt', dir: 'desc' },
    limit: 100_000,
  })
  const out: Api.SharedSession[] = []
  const names = new Map<string, string>()
  for (const x of page.items) {
    if (out.length >= MAX_SESSIONS) break
    const mark = markOf(x)
    if (!mark || !(await vis.canReadMark({ contactId: p.contactId }, mark))) continue
    const employeeId = x.data.employeeId
    if (!names.has(employeeId)) names.set(employeeId, (await s.directory.employees.get(employeeId))?.data.name ?? employeeId)
    out.push({
      id: x.id,
      title: x.data.title,
      employeeId,
      employeeName: names.get(employeeId)!,
      status: x.data.status,
      updatedAt: x.updatedAt,
    })
  }
  return out
}

/** Who something was shared with: named people, harness chat channels, Slack channels, or the whole company. */
export interface ShareAudience {
  contacts?: string[]
  channels?: string[]
  /** Slack channel ids (e.g. `C0TEST0001`): everyone in the channel, guests included. */
  slackChannels?: string[]
  company?: boolean
}

/**
 * Whether a Slack channel's member is this contact. The Slack integration provides it (it knows the channel's
 * members); without it, a share to a Slack channel opens for nobody but admins and the people named.
 */
export type SlackChannelMembership = (contactId: string, slackChannelId: string) => Promise<boolean>

/**
 * Whether a signed-in person (a guest too: docs/spec.md "Guests") may open something shared with `audience`:
 * admins always; everyone signed in for a company share ("everyone in the company" includes guests); the people
 * named; members of a harness channel it was shared to; and members of a Slack channel it was shared to, through
 * `slackChannelMember` (the Slack integration's `mayOpenAsSlackChannelMember`).
 */
export async function mayOpenShared(
  s: Pick<Services, 'records' | 'chat' | 'store' | 'sessions' | 'directory'>,
  p: Pick<Principal, 'contactId' | 'access'>,
  audience: ShareAudience,
  opts: { slackChannelMember?: SlackChannelMembership } = {},
): Promise<boolean> {
  if (p.access === 'admin' || audience.company) return true
  if (audience.contacts?.includes(p.contactId)) return true
  if (audience.channels?.length) {
    const vis = new ChatVisibility(s)
    for (const ch of audience.channels) if (await vis.canSeeChannel(p.contactId, ch).catch(() => false)) return true
  }
  if (audience.slackChannels?.length && opts.slackChannelMember)
    for (const ch of audience.slackChannels) if (await opts.slackChannelMember(p.contactId, ch).catch(() => false)) return true
  return false
}
