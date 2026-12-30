/**
 * The words the UI uses for the harness's internal terms (docs/stylebook.md#plain-language). One place, so a
 * thing has the same name on every page: event sources (`mcp:slack` → Slack), event types (`message.posted` →
 * Message posted), subject systems, and the concepts behind routing ("router context" → Intake). Raw ids stay
 * available for tooltips; API field names don't change.
 */

/** A friendly label, and a one-line explanation for a "what's this?" hover. */
export interface Term {
  label: string
  explain: string
}

/** The concepts the UI names, with the internal term each replaces. */
export const CONCEPTS = {
  /** An employee's router context: the session that reads what comes in and decides what to do. */
  intake: {
    label: 'Intake',
    explain:
      'The employee’s intake reads everything that comes in for it and decides what to do: answer, start work, or hand it to an ongoing session.',
  },
  /** Router contexts and context sessions together: what the Sessions list hides unless asked. */
  background: {
    label: 'Background sessions',
    explain:
      'Each employee’s intake and its ongoing sessions. They read and route what comes in, and the work people asked for is in sessions of its own.',
  },
  /** A context session: one session a trigger delivers every matching event into. */
  ongoing: {
    label: 'Ongoing session',
    explain: 'One session that handles every matching event, so it remembers what it learned from the earlier ones.',
  },
  /** `fork: true` on a trigger. */
  fork: {
    label: 'Separate session per event',
    explain:
      'Each event starts its own copy of the session: it begins from what the session knows, and the session stays as it is.',
  },
  /** A subscription: a session following one subject. */
  subscription: {
    label: 'Follows a thread',
    explain:
      'The session follows a thread, issue or merge request it works on: new events about it reach the session directly, without a trigger.',
  },
  /** A delivery: an event handed to a session. */
  delivery: {
    label: 'Sent to',
    explain: 'Where the event went: the session (and run) it was handed to, and the rule that sent it there.',
  },
  /** An event's subject: the thing it is about. */
  subject: {
    label: 'Thread/issue',
    explain: 'What the event is about: a chat thread, an issue, a merge request or a ticket.',
  },
  trigger: {
    label: 'Trigger',
    explain: 'A rule: when an event like this comes in, send it to an employee.',
  },
  primary: {
    label: 'Acts on it',
    explain: 'New messages there are for this session to act on, even when nobody tags it.',
  },
  context: {
    label: 'Reads along',
    explain: 'The session sees what happens there for context, and acts only when it’s asked.',
  },
  unmatched: {
    label: 'Unmatched',
    explain: 'No trigger, follow or tag took the event, so an employee’s intake read it.',
  },
  nowhere: {
    label: 'Delivered to nobody',
    explain: 'Nobody needed it: a session’s own reply, or people talking among themselves.',
  },
} as const satisfies Record<string, Term>

export type Concept = keyof typeof CONCEPTS

/** Systems (integrations, and where events come from), by their bare name. */
const SYSTEMS: Record<string, string> = {
  slack: 'Slack',
  gitlab: 'GitLab',
  github: 'GitHub',
  linear: 'Linear',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  zendesk: 'Zendesk',
  stripe: 'Stripe',
  jira: 'Jira',
  sentry: 'Sentry',
  chat: 'Harness chat',
  mp: 'Harness chat',
  webhook: 'Webhook',
  webhooks: 'Webhook',
  schedule: 'Schedule',
  scheduler: 'Schedule',
  timer: 'Timer',
  harness: 'Harness',
  router: 'Intake',
  ui: 'Web app',
  api: 'API',
  email: 'Email',
}

const capital = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

/** The bare system of a source: `mcp:slack`, `integration:slack` and `slack` are all `slack`. */
export const sourceSystem = (source: string) => source.replace(/^(mcp|integration|integrations)[:.]/, '').toLowerCase()

/** An event source in words: `mcp:slack` → Slack, `integration:gitlab` → GitLab, `webhook:deploys` → Webhook · deploys. */
export function sourceLabel(source: string): string {
  if (!source || source === '*') return 'Any source'
  const bare = source.replace(/^(mcp|integration|integrations)[:.]/, '')
  const [head, ...rest] = bare.split(':')
  const name = SYSTEMS[head!.toLowerCase()] ?? capital(head!)
  return rest.length ? `${name} · ${rest.join(':')}` : name
}

/** A subject's system in words (`mp` → Harness chat, `gitlab` → GitLab). */
export const systemLabel = (system: string) => SYSTEMS[system.toLowerCase()] ?? capital(system)

/** Event types worth a better name than their spelled-out id. */
const EVENT_TYPES: Record<string, string> = {
  'message.posted': 'Message posted',
  'message.mentioned': 'Mentioned in a message',
  'message.direct': 'Direct message',
  'message.replied': 'Reply in a thread',
  'message.edited': 'Message edited',
  'message.deleted': 'Message deleted',
  'reaction.added': 'Reaction added',
  'interaction.answered': 'Question answered',
  'issue.created': 'Issue created',
  'issue.assigned': 'Issue assigned',
  'issue.unassigned': 'Issue unassigned',
  'issue.updated': 'Issue updated',
  'issue.labeled': 'Issue labelled',
  'issue.state_changed': 'Issue status changed',
  'issue.removed': 'Issue removed',
  'issue.opened': 'Issue opened',
  'issue.closed': 'Issue closed',
  'comment.created': 'Comment added',
  'comment.added': 'Comment added',
  'merge_request.opened': 'Merge request opened',
  'merge_request.updated': 'Merge request updated',
  'merge_request.merged': 'Merge request merged',
  'merge_request.closed': 'Merge request closed',
  'merge_request.approved': 'Merge request approved',
  'pull_request.opened': 'Pull request opened',
  'pull_request.approved': 'Pull request approved',
  'pipeline.failed': 'Pipeline failed',
  'pipeline.succeeded': 'Pipeline passed',
  'pipeline.success': 'Pipeline passed',
  'job.failed': 'CI job failed',
  push: 'Code pushed',
  'schedule.fired': 'Schedule time came',
  'task.assigned': 'Task assigned',
  'ticket.created': 'Ticket created',
  'run.failed': 'Run failed',
  'run.completed': 'Run finished',
}

/** An event type in words: `message.posted` → Message posted; unknown ones spelled out (`build.finished` → Build finished). */
export function eventLabel(type: string): string {
  if (!type || type === '*') return 'Any event'
  const known = EVENT_TYPES[type]
  if (known) return known
  if (type.endsWith('.*')) return `Any ${type.slice(0, -2).replace(/[._]/g, ' ')} event`
  return capital(type.replace(/[._]/g, ' '))
}

/** How a session started (`startedFrom`), in words. */
export const STARTED_FROM: Record<string, string> = {
  chat: 'Chat thread',
  procedure: 'Procedure',
  trigger: 'Trigger or integration',
  handoff: 'Handed off by intake',
  session: 'Another session',
  manual: 'Started by hand',
  router: 'Intake sessions',
}

/** A session's `meta.role`, in words (`router` → Intake). */
export function sessionRoleLabel(role: string | undefined): string | undefined {
  if (role === 'router') return CONCEPTS.intake.label
  if (role === 'router-retired') return 'Old intake'
  if (role === 'procedure-context') return 'Procedure context'
  return undefined
}

/** Where a trigger sends events, in words: intake, an ongoing session, or a separate session per event. */
export function triggerTarget(t: { fork?: boolean; isIntake?: boolean; contextTitle?: string | null }): string {
  if (t.isIntake) return `${CONCEPTS.intake.label}`
  if (t.fork) return `${CONCEPTS.fork.label}${t.contextTitle ? ` from ${t.contextTitle}` : ''}`
  return t.contextTitle ?? CONCEPTS.ongoing.label
}

/** A subscription's role in words: primary ones act on new messages, the rest read along. */
export const subscriptionRole = (primary: boolean) => (primary ? CONCEPTS.primary : CONCEPTS.context)
