import type { App } from './schema.ts'

/** Who wants to open an app: a signed-in contact, whether they are an admin, and contacts that read as them. */
export interface AppViewer {
  contactId: string
  admin?: boolean
  /** Other contact ids that read as this viewer (their local agents). */
  also?: string[]
}

/** What the access check needs beyond the app: channel membership, now. */
export interface AppViewFacts {
  /** Whether any of these contacts is a member of the harness chat channel. */
  inChannel(channelId: string, contactIds: string[]): Promise<boolean>
  /** Whether any of these contacts is in the Slack channel now, as the app's employee's bot sees it. */
  inSlackChannel?(channelId: string, contactIds: string[], employeeId: string): Promise<boolean>
}

/**
 * Whether a signed-in viewer may open an app (docs/spec.md "Apps"): admins, its owner, and whoever it
 * is shared with (people, the members of a harness or Slack channel now, everyone signed in). Public apps are checked
 * where they are served: anyone may open them, signed in or not.
 */
export async function canViewApp(a: App, v: AppViewer, facts: AppViewFacts): Promise<boolean> {
  if (v.admin) return true
  const ids = [v.contactId, ...(v.also ?? [])]
  if (a.data.ownerContactId && ids.includes(a.data.ownerContactId)) return true
  const s = a.data.sharing
  if (s.company) return true
  if (s.contacts.some((c) => ids.includes(c))) return true
  for (const ch of s.channels) if (await facts.inChannel(ch, ids).catch(() => false)) return true
  if (facts.inSlackChannel)
    for (const ch of s.slackChannels ?? []) if (await facts.inSlackChannel(ch, ids, a.data.runAs).catch(() => false)) return true
  return false
}

/** Whether a person manages an app (settings, sharing, maintainers, releases, deleting it): admins and its owner. */
export function canManageApp(a: App, v: Pick<AppViewer, 'contactId' | 'admin'>): boolean {
  return !!v.admin || (!!a.data.ownerContactId && a.data.ownerContactId === v.contactId)
}

/** Whether anyone may open the app without signing in now. */
export function isPublicApp(a: App, publicApps: boolean): boolean {
  return publicApps && !!a.data.public?.approvedAt
}
