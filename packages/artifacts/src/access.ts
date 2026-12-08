import type { Artifact } from './schema.ts'

/** Who wants to open an artifact: a signed-in contact, whether they are an admin, and contacts that read as them. */
export interface ArtifactViewer {
  contactId: string
  admin?: boolean
  /** Other contact ids that read as this viewer (their local agents). */
  also?: string[]
}

/** What the access check needs to know beyond the artifact: channel membership, now. */
export interface ViewFacts {
  /** Whether any of these contacts is a member of the harness chat channel. */
  inChannel(channelId: string, contactIds: string[]): Promise<boolean>
  /**
   * Whether any of these contacts may open it as a member of the Slack channel (the `slack_channel` audience). Pluggable:
   * the Slack integration answers it; without it nobody gets in that way.
   */
  inSlackChannel?(channelId: string, contactIds: string[]): Promise<boolean>
}

/**
 * Whether a viewer may open an artifact (docs/spec.md#artifacts). Private by default: admins, and the person the work
 * was for. Then whoever it was shared with: people by contact, the members of a harness chat channel (checked now,
 * so someone who left the channel loses access), and everyone signed in when it is shared with the company. A public
 * link is not a viewer: it is checked where it is served.
 */
export async function canViewArtifact(a: Artifact, v: ArtifactViewer, facts: ViewFacts): Promise<boolean> {
  if (v.admin) return true
  const ids = [v.contactId, ...(v.also ?? [])]
  if (a.data.requesterId && ids.includes(a.data.requesterId)) return true
  const s = a.data.sharing
  if (s.company) return true
  if (s.contacts.some((c) => ids.includes(c))) return true
  for (const ch of s.channels) if (await facts.inChannel(ch, ids)) return true
  if (facts.inSlackChannel) for (const ch of s.slackChannels ?? []) if (await facts.inSlackChannel(ch, ids)) return true
  return false
}

/** Whether a person may change who sees an artifact: admins and the person it was made for. */
export function canManageArtifact(a: Artifact, v: ArtifactViewer): boolean {
  return !!v.admin || (!!a.data.requesterId && a.data.requesterId === v.contactId)
}

/** Whether an artifact can be opened by its public link now. */
export function isPublic(a: Artifact, publicLinks: boolean): boolean {
  return publicLinks && !!a.data.public?.approvedAt && !!a.data.public.token
}
