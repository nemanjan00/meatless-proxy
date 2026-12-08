import type { Json } from '@mp/core'
import { escapeMrkdwn } from './blocks.ts'

/**
 * Slack as a home for people who never open the harness's web UI (docs/spec.md, "Slack as a home"): the
 * employee's App Home tab, link unfurls for harness links, and the slash command. The integration does the
 * Slack side (events, signatures, Block Kit, `views.publish`, `chat.unfurl`); what goes in them (a person's
 * requests, what was shared with them, who may see a link) comes from the harness through `SlackSurfaces`.
 */

/** Where a request a person made stands, as the Home tab and `/<employee> status` show it. */
export type SlackRequestStatus = 'working' | 'waiting_on_you' | 'done' | 'stopped'

/** One thing a person asked the employee for. */
export interface SlackHomeRequest {
  /** The request in one line. */
  title: string
  status: SlackRequestStatus
  /** When it was asked (ISO). */
  at: string
  /** What it's waiting for, or how it ended, in a few words. */
  detail?: string
  /** The Slack conversation it lives in: the Home tab links it. */
  thread?: { channel: string; ts: string }
}

/** Something shared with the person, or waiting for them: an artifact, a live preview, a form, a proposal. */
export interface SlackHomeItem {
  kind: 'artifact' | 'preview' | 'form' | 'proposal'
  title: string
  /** Where it opens (a harness link, or the Slack message with the form). */
  url?: string
  detail?: string
  /** A form in Slack: the message it was asked in (linked when there's no url). */
  thread?: { channel: string; ts: string }
}

/** The employee, as the Home tab and `/<employee> help` introduce it. */
export interface SlackEmployeeProfile {
  name: string
  /** Its title, e.g. "Release manager". */
  role?: string
  /** What it does, in a sentence or two. */
  description?: string
  /** Things people may ask it, e.g. "draft the release notes for 2.4". */
  examples?: string[]
}

/** What the Home tab shows one person. Everything in it is that person's own, or shared with them. */
export interface SlackHomeData {
  employee: SlackEmployeeProfile
  /** The person, when the harness knows them. */
  person?: { name: string }
  requests: SlackHomeRequest[]
  shared: SlackHomeItem[]
  proposals: SlackHomeItem[]
  /** Where everything is in the web UI, for those who use it. */
  webUrl?: string
  /** The employee's slash command (`/foxy`), for "how to ask". */
  command?: string
}

/** Who can read a Slack conversation a link was posted in. */
export interface SlackAudience {
  /** `dm`: the person and the app; `group_dm`: a few people; `private` and `public` channels. */
  kind: 'dm' | 'group_dm' | 'private' | 'public'
  /** Shared with another organisation (Slack Connect): people outside the company read it. */
  external: boolean
  /** The Slack user ids of its members other than this app's bot; undefined when there are too many to list. */
  members?: string[]
}

/** A harness link posted in Slack (`link_shared`), to unfurl if everyone who reads the conversation may see it. */
export interface SlackUnfurlRequest {
  url: string
  /** Who posted it; undefined when this app's own bot did (the employee posting its own link). */
  poster?: string
  channel: string
  audience: SlackAudience
}

/** What an unfurl shows: never more than the whole audience may see. */
export interface SlackUnfurlCard {
  title: string
  description?: string
  /** What it is: "Artifact · report", "Live preview", "Session". */
  kind: string
  /** Who made it, e.g. the employee's name. */
  owner?: string
  /** Who can open it, in words: "Shared with #design", "Only Ana and admins". */
  access: string
  /** The link's own address (the button opens it). */
  url: string
}

/** What the harness gives the Slack integration for the Home tab and unfurls. */
export interface SlackSurfaces {
  /** The Home tab of one Slack user; null when there's nothing to show (e.g. the employee is gone). */
  home?(slackUserId: string): Promise<SlackHomeData | null>
  /** A link's unfurl, or null to leave it alone (not a harness link, or not for everyone in the conversation). */
  unfurl?(req: SlackUnfurlRequest): Promise<SlackUnfurlCard | null>
}

/**
 * An employee's slash command, from its handle: `/foxy`. Slack allows lowercase letters, digits, `-` and `_`,
 * at most 32 characters with the slash.
 */
export function slackCommandFor(handle: string): string {
  const name = handle
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31)
  return `/${name || 'vegan'}`
}

/** Shortens text for a block (section text is at most 3000 characters, header 150, context elements 2000). */
export const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** A link in mrkdwn, `<url|label>`: the label escaped, and `|` and `>` kept out of the url. */
export const mrkdwnLink = (url: string, label: string) =>
  /^https?:\/\/[^\s|<>]+$/.test(url) ? `<${url}|${escapeMrkdwn(label).replace(/\|/g, '¦')}>` : escapeMrkdwn(label)

const STATUS_LABEL: Record<SlackRequestStatus, string> = {
  working: ':hourglass_flowing_sand: Working on it',
  waiting_on_you: ':raising_hand: Waiting on you',
  done: ':white_check_mark: Done',
  stopped: ':heavy_minus_sign: Stopped',
}

const KIND_ICON: Record<SlackHomeItem['kind'], string> = {
  artifact: ':page_facing_up:',
  preview: ':globe_with_meridians:',
  form: ':memo:',
  proposal: ':ballot_box_with_ballot:',
}

/** Most requests, shared items and proposals the Home tab lists (a view has at most 100 blocks). */
export const HOME_MAX_ITEMS = 10

const section = (text: string): Json => ({ type: 'section', text: { type: 'mrkdwn', text: clipText(text, 3000) } })
const context = (text: string): Json => ({ type: 'context', elements: [{ type: 'mrkdwn', text: clipText(text, 2000) }] })
const header = (text: string): Json => ({ type: 'header', text: { type: 'plain_text', text: clipText(text, 150), emoji: true } })
const divider: Json = { type: 'divider' }

/** The "how to ask" lines, for the Home tab, the slash command's help and the welcome message. */
export function howToAsk(name: string, command?: string): string[] {
  return [
    `• *Send me a DM* here (the Messages tab) with what you need, in plain words. I answer in the same conversation.`,
    `• *Mention me* in a channel I'm in (\`@${escapeMrkdwn(name)}\`) to ask about the conversation there; I answer in the thread.`,
    ...(command
      ? [
          `• *Type \`${command} <what you need>\`* anywhere in Slack: I start a DM with you about it. \`${command} status\` lists what you asked me.`,
        ]
      : []),
    `• When I need a choice or a few details I ask with buttons; links I share open in the browser (sign in once with your company account the first time).`,
  ]
}

/**
 * The Home tab for one person (`views.publish`): who the employee is, what they asked it and where each
 * request stands, what's shared with them, proposals they asked for, and how to ask. `link` turns a Slack
 * conversation into a link (null when it can't).
 */
export function buildHomeView(
  data: SlackHomeData,
  opts: { command?: string; link?: (thread: { channel: string; ts: string }) => string | undefined; now?: string } = {},
): Json {
  const e = data.employee
  const command = opts.command ?? data.command
  const blocks: Json[] = [header(`${e.name}${e.role ? ` · ${e.role}` : ''}`)]
  blocks.push(
    section(
      `${e.description ? `${escapeMrkdwn(e.description)}\n\n` : ''}I'm an AI employee: I do the work myself, and tell you when I'm stuck or need you.`,
    ),
  )
  if (e.examples?.length)
    blocks.push(
      section(
        `*You can ask me things like*\n${e.examples
          .slice(0, 5)
          .map((x) => `• _${escapeMrkdwn(x)}_`)
          .join('\n')}`,
      ),
    )
  blocks.push(divider)

  const linkOf = (label: string, url: string | undefined, thread?: { channel: string; ts: string }) => {
    const target = url ?? (thread ? opts.link?.(thread) : undefined)
    return target ? mrkdwnLink(target, label) : escapeMrkdwn(label)
  }

  blocks.push(header('Your requests'))
  if (!data.requests.length)
    blocks.push(context(`Nothing yet. ${data.person ? 'Ask me something' : 'Send me a DM'} to get started.`))
  for (const r of data.requests.slice(0, HOME_MAX_ITEMS))
    blocks.push(
      section(
        `${linkOf(clipText(r.title, 200), undefined, r.thread)}\n${STATUS_LABEL[r.status]}${r.detail ? ` · ${escapeMrkdwn(clipText(r.detail, 300))}` : ''} · <!date^${Math.floor(Date.parse(r.at) / 1000)}^{date_short_pretty} {time}|${r.at}>`,
      ),
    )

  if (data.shared.length) {
    blocks.push(divider, header('Shared with you'))
    for (const s of data.shared.slice(0, HOME_MAX_ITEMS))
      blocks.push(
        section(
          `${KIND_ICON[s.kind]} ${linkOf(clipText(s.title, 200), s.url, s.thread)}${s.detail ? `\n${escapeMrkdwn(clipText(s.detail, 300))}` : ''}`,
        ),
      )
  }
  if (data.proposals.length) {
    blocks.push(divider, header('Proposals you asked for'))
    for (const p of data.proposals.slice(0, HOME_MAX_ITEMS))
      blocks.push(
        section(
          `${KIND_ICON.proposal} ${linkOf(clipText(p.title, 200), p.url)}${p.detail ? `\n${escapeMrkdwn(clipText(p.detail, 300))}` : ''}`,
        ),
      )
  }

  blocks.push(divider, header('How to ask'), section(howToAsk(e.name, command).join('\n')))
  blocks.push(
    context(
      `Updated ${opts.now ? `<!date^${Math.floor(Date.parse(opts.now) / 1000)}^{time}|${opts.now}>` : 'just now'}${data.webUrl ? ` · ${mrkdwnLink(data.webUrl, 'Everything in the browser')}` : ''}`,
    ),
  )
  return { type: 'home', blocks: blocks.slice(0, 100) }
}

/** An unfurl as Block Kit (`chat.unfurl`'s `unfurls` value for one URL). */
export function buildUnfurl(card: SlackUnfurlCard): Json {
  const text = `*${mrkdwnLink(card.url, clipText(card.title, 200))}*${card.description ? `\n${escapeMrkdwn(clipText(card.description, 500))}` : ''}`
  return {
    blocks: [
      section(text),
      context(
        [card.kind, card.owner ? `by ${card.owner}` : undefined, card.access]
          .filter(Boolean)
          .map((x) => escapeMrkdwn(x!))
          .join(' · '),
      ),
    ],
  }
}

/** What a slash command asks for. */
export type SlackCommand = { kind: 'help' } | { kind: 'status' } | { kind: 'ask'; text: string }

/** `/<employee> help`, `/<employee> status`, or anything else: an ask. Empty is help. */
export function parseCommand(text: string): SlackCommand {
  const t = text.trim()
  if (!t || /^(help|\?|hi|hello)$/i.test(t)) return { kind: 'help' }
  if (/^(status|my requests|requests|list)$/i.test(t)) return { kind: 'status' }
  return { kind: 'ask', text: t }
}

/** The slash command's help, as an ephemeral message. */
export function commandHelp(profile: SlackEmployeeProfile | undefined, command: string): { text: string; blocks: Json[] } {
  const name = profile?.name ?? 'this employee'
  const intro = `${profile ? `*${escapeMrkdwn(profile.name)}*${profile.role ? `, ${escapeMrkdwn(profile.role)}` : ''}. ` : ''}${profile?.description ? `${escapeMrkdwn(profile.description)} ` : ''}I'm an AI employee.`
  const blocks: Json[] = [section(intro), section(howToAsk(name, command).join('\n'))]
  if (profile?.examples?.length)
    blocks.push(
      context(
        `Try: ${profile.examples
          .slice(0, 3)
          .map((x) => `\`${command} ${escapeMrkdwn(x)}\``)
          .join(' · ')}`,
      ),
    )
  return { text: `${name}: send me a DM, mention me, or ${command} <what you need>`, blocks }
}

/** The slash command's `status`: the person's requests, newest first. */
export function commandStatus(
  requests: SlackHomeRequest[],
  link?: (thread: { channel: string; ts: string }) => string | undefined,
): { text: string; blocks: Json[] } {
  if (!requests.length)
    return { text: 'You have no requests with me yet.', blocks: [section('You have no requests with me yet.')] }
  const open = requests.filter((r) => r.status === 'working' || r.status === 'waiting_on_you')
  const lines = requests.slice(0, HOME_MAX_ITEMS).map((r) => {
    const url = r.thread ? link?.(r.thread) : undefined
    const title = url ? mrkdwnLink(url, clipText(r.title, 150)) : escapeMrkdwn(clipText(r.title, 150))
    return `${STATUS_LABEL[r.status]} · ${title}${r.detail ? ` _(${escapeMrkdwn(clipText(r.detail, 120))})_` : ''}`
  })
  const head = open.length ? `${open.length} open request${open.length === 1 ? '' : 's'}` : 'Nothing open'
  return { text: `${head}.`, blocks: [section(`*${head}*`), section(lines.join('\n'))] }
}

/**
 * The welcome a person gets the first time they write to an employee (or when an admin has it introduce
 * itself): what it can do, how to ask, that it's an AI, and where results show up. `custom` replaces the
 * opening (the employee's own words); the how-to stays.
 */
export function welcomeMessage(
  profile: SlackEmployeeProfile,
  opts: { command?: string; custom?: string } = {},
): { text: string; blocks: Json[] } {
  const opening = opts.custom?.trim()
    ? escapeMrkdwn(opts.custom.trim())
    : `Hi, I'm *${escapeMrkdwn(profile.name)}*${profile.role ? `, ${escapeMrkdwn(profile.role)}` : ''}. ${profile.description ? `${escapeMrkdwn(profile.description)} ` : ''}I'm an AI employee: I do the work myself and tell you when I'm stuck or need you.`
  const blocks: Json[] = [section(opening)]
  if (profile.examples?.length)
    blocks.push(
      section(
        `*You can ask me things like*\n${profile.examples
          .slice(0, 4)
          .map((x) => `• _${escapeMrkdwn(x)}_`)
          .join('\n')}`,
      ),
    )
  blocks.push(section(`*How to ask*\n${howToAsk(profile.name, opts.command).join('\n')}`))
  blocks.push(
    context(
      'Results show up where you asked: in this DM or the thread. Open my *Home* tab for your requests, what I shared with you, and anything waiting on you.',
    ),
  )
  return { text: `Hi, I'm ${profile.name}, an AI employee. Here's how to work with me.`, blocks }
}
