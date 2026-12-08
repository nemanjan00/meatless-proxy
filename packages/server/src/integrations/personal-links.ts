import type { Hooks } from '@mp/core'
import { beforeToolCall } from '@mp/runner'
import { PERSONAL_LINK_PREFIX } from '../previews/shares.ts'

/**
 * Paths only personal links have: whoever opens one acts as the person it was made for (a preview share's
 * `/__mp_preview/s/<share>.<contact>.<key>`). Other personal links add their marker here.
 */
export const PERSONAL_LINK_MARKERS: string[] = [PERSONAL_LINK_PREFIX]

/** Slack tools that post text people read, and the argument naming where. */
const POSTING_TOOLS = ['post_message', 'reply', 'post_blocks', 'update_message', 'ask', 'upload_file']

/**
 * Whether a Slack conversation is one person's: a DM (`D…`), or a user id (`U…`, `W…`), which Slack opens as one.
 * Channels (`C…`) and group DMs (`G…`, or `C…` with several people) are read by others.
 */
export const isOneToOne = (channel: string) => /^[DUW][A-Z0-9]+$/.test(channel)

/** Whether any of the call's text carries a personal link. */
export function hasPersonalLink(args: unknown): boolean {
  const text = JSON.stringify(args ?? null)
  return PERSONAL_LINK_MARKERS.some((m) => text.includes(m))
}

/**
 * Personal links stay 1:1 (docs/spec.md, "Sharing a port"): a Slack post with one into a channel or group DM is
 * refused before it's sent, since anyone there who clicks it would open the app as that person. DMs are fine.
 */
export function registerPersonalLinkPolicy(hooks: Hooks, integration = 'slack'): () => void {
  const tools = new Set(POSTING_TOOLS.map((t) => `mcp.${integration}.${t}`))
  return hooks.on(beforeToolCall, async ({ tool, args }) => {
    if (!tools.has(tool.name) || !hasPersonalLink(args)) return undefined
    const channel = String((args as { channel?: unknown } | null)?.channel ?? '')
    if (isOneToOne(channel)) return undefined
    return {
      deny:
        "That message has a personal link in it, and this is a conversation others read: anyone who opens it would act as the person it's for. " +
        'Post the plain link instead (the app\'s url from env.share or env.preview, or the artifact\'s link): share it with this channel (env.share { audience: "slack_channel" }, artifacts.share with slack_channel:<id>) or with the people, and they open it after signing in with Slack once. ' +
        'Send a personal link only to its person, in a DM with them (mcp.slack.open_dm, then post there).',
    }
  })
}
