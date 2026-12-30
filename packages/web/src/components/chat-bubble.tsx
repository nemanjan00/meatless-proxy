import type { ApiEntry, EventEntryContent, Message } from '@mp/api'
import { ChevronRight, CornerDownRight, ExternalLink, Forward, Hash, Lock, MessagesSquare, ShieldAlert, User } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Link, useInRouterContext } from 'react-router'
import { FileTypeIcon } from '@/components/file-icon.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import type { ChatFile, ChatMessage, ChatPlan, ChatReaction, ChatRecords } from '@/lib/chat-messages.ts'
import { chatThreadIds, messageKey } from '@/lib/chat-messages.ts'
import { useApi, useLoad } from '@/lib/api.tsx'
import { emojiLabel } from '@/lib/emoji.ts'
import { Mrkdwn, type MrkdwnNames, mrkdwnToText } from '@/lib/mrkdwn.tsx'
import { cn } from '@/lib/utils.ts'

/**
 * Chat messages in a session's history (lib/chat-messages.ts): what people wrote in Slack, Telegram or the
 * harness's own chat on the left, with their picture, and what the employee posted on the right, in its colour.
 * The raw event text or the tool call stays one click away.
 */

/** What the page knows that a message alone doesn't say. */
export interface ChatContext {
  /** The session's employee: its messages carry its name and avatar. */
  employee?: { id: string; name: string }
  /** People by platform handle (`slack:U0ANA`): their name and contact id (for the picture). */
  people?: ReadonlyMap<string, { contactId: string; name: string }>
  /** The Slack workspace id: messages get an "Open in Slack" link. */
  slackTeamId?: string
  /** A URL for a file in the employee's files (an upload's preview); undefined when it can't be shown. */
  fileUrl?(path: string): string | undefined
  /** A harness chat attachment's URL (`GET /api/chat/attachments/:id`). */
  attachmentUrl?(id: string): string | undefined
  /** Harness chat threads and channels the history is about, for authors, attachments and reactions. */
  chat?: ChatRecords
}

/**
 * The chat context of a session page: the employee, the people (for names and pictures, loaded once the
 * history has a chat message) and the Slack workspace (from the first Slack event's payload, for links).
 */
export function useChatContext(employee: { id: string; name: string } | undefined, entries: ApiEntry[] | undefined): ChatContext {
  const api = useApi()
  const events = (entries ?? []).filter((e) => e.kind === 'event').map((e) => e.content as unknown as EventEntryContent)
  const hasChat = events.some((c) => /(^|:)(slack|telegram|whatsapp)$/.test(c.source) || c.source === 'chat')
  // Harness chat: the threads (who wrote what, attachments, reactions) and the channels (names, DMs).
  const threadIds = chatThreadIds(entries ?? []).slice(0, 40)
  const threadKey = threadIds.join(',')
  const threads = useLoad(
    (a) =>
      Promise.all(
        threadIds.map((id) =>
          a.thread(id).then(
            (t): [string, Message[]] => [id, [t.root, ...t.replies]],
            () => null,
          ),
        ),
      ).then((list) => new Map(list.filter((x) => x !== null))),
    [threadKey],
  )
  const channels = useLoad(
    (a) =>
      threadKey
        ? a.channels().then(
            (list) => new Map(list.map((c) => [c.channel.id, { name: c.channel.data.name, dm: c.channel.data.dm === true }])),
            () => null,
          )
        : Promise.resolve(null),
    [!!threadKey],
  )
  const slackEvent = events.find((c) => /(^|:)slack$/.test(c.source))?.eventId
  const people = useLoad((a) => (hasChat ? a.people() : Promise.resolve(null)), [hasChat])
  const team = useLoad(
    (a) =>
      slackEvent
        ? a.getEvent(slackEvent).then(
            (d) => {
              const p = d.event.data.payload as { team_id?: unknown } | undefined
              return typeof p?.team_id === 'string' ? p.team_id : null
            },
            () => null,
          )
        : Promise.resolve(null),
    [slackEvent],
  )
  const byHandle = useMemo(() => {
    const map = new Map<string, { contactId: string; name: string }>()
    for (const p of people.data ?? [])
      for (const h of p.contact.data.handles ?? [])
        map.set(`${h.system}:${h.id}`, { contactId: p.contact.id, name: p.contact.data.name })
    return map
  }, [people.data])
  const empId = employee?.id
  const empName = employee?.name
  return useMemo(
    () => ({
      ...(empId && empName ? { employee: { id: empId, name: empName } } : {}),
      people: byHandle,
      ...(team.data ? { slackTeamId: team.data } : {}),
      ...(empId ? { fileUrl: (path: string) => api.fileUrl(empId, path.replace(/^\/work\/files(?=\/)/, '')) || undefined } : {}),
      attachmentUrl: (id: string) => api.attachmentUrl(id) || undefined,
      chat: {
        ...(threads.data?.size ? { threads: threads.data } : {}),
        ...(channels.data ? { channels: channels.data } : {}),
      },
    }),
    [empId, empName, byHandle, team.data, api, threads.data, channels.data],
  )
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const PLATFORM: Record<ChatMessage['platform'], string> = {
  slack: 'Slack',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  chat: 'Chat',
  session: 'Session',
}

/** A link inside the app: the router's when there is one (the page), else a plain link (tests, previews). */
function AppLink({ to, className, title, children }: { to: string; className?: string; title?: string; children: ReactNode }) {
  const routed = useInRouterContext()
  const props = { className, title, 'data-testid': 'chat-open' }
  return routed ? (
    <Link to={to} {...props}>
      {children}
    </Link>
  ) : (
    <a href={to} {...props}>
      {children}
    </a>
  )
}

/** Names for mentions: the page's people first, then names seen in this history. */
export function chatNames(plan: Pick<ChatPlan, 'names' | 'channels'>, ctx: ChatContext): MrkdwnNames {
  return {
    user: (id) => ctx.people?.get(`slack:${id}`)?.name ?? plan.names.get(`slack:${id}`),
    channel: (id) => plan.channels.get(id),
  }
}

/** Where a message opens in its app, when the page can build the link. */
function openLink(m: ChatMessage, ctx: ChatContext): string | undefined {
  if (m.link) return m.link
  if (m.platform === 'chat' && m.chat?.channelId && m.chat.threadId)
    return `/chat/${encodeURIComponent(m.chat.channelId)}/${encodeURIComponent(m.chat.threadId)}`
  if (m.platform === 'slack' && ctx.slackTeamId && m.channel.id && /^[A-Z0-9]+$/.test(m.channel.id)) {
    const base = `https://app.slack.com/client/${encodeURIComponent(ctx.slackTeamId)}/${m.channel.id}`
    // The thread itself when the message is in one, else the message as the root of its own thread.
    const root = m.inThread ? m.threadKey.split('/')[1] : m.ts
    return root && /^\d+\.\d+$/.test(root) ? `${base}/thread/${m.channel.id}-${root}` : base
  }
  return undefined
}

function authorOf(m: ChatMessage, ctx: ChatContext) {
  if (m.direction === 'out') return { name: ctx.employee?.name ?? 'Employee', contactId: undefined, ai: true }
  // Harness chat authors are contacts, employees or sessions by id.
  if (m.platform === 'chat' || m.platform === 'session') {
    const ai = m.author?.kind === 'employee' || m.author?.kind === 'session'
    const fallback = ai ? 'An AI employee' : 'Someone'
    return {
      name: m.author?.name ?? fallback,
      contactId: !ai && m.author?.id && !m.author.agentFor ? m.author.id : undefined,
      ai,
    }
  }
  const known = m.author?.id ? ctx.people?.get(`${m.platform}:${m.author.id}`) : undefined
  return { name: known?.name ?? m.author?.name ?? m.author?.id ?? 'Someone', contactId: known?.contactId, ai: false }
}

function Avatar({
  m,
  who,
  ctx,
  className,
}: {
  m: ChatMessage
  who: ReturnType<typeof authorOf>
  ctx: ChatContext
  className: string
}) {
  if (m.direction === 'out') return <EmployeeAvatar name={who.name} id={ctx.employee?.id} className={className} />
  if (who.ai) return <EmployeeAvatar name={who.name.replace(/^@/, '').split('#')[0]!} className={className} />
  return <PersonAvatar name={who.name} contactId={who.contactId} className={className} />
}

/** The author's name, with an employee's @handle or a local agent's person quieter after it. */
function AuthorName({ m, name }: { m: ChatMessage; name: string }) {
  const session = name.startsWith('@') ? name.indexOf('#') : -1
  return (
    <span className={cn('flex min-w-0 max-w-full items-baseline', session > 0 ? 'gap-x-0' : 'gap-1')} title={m.author?.id}>
      {session > 0 ? (
        <>
          <span className="shrink-0 font-medium text-foreground">{name.slice(0, session)}</span>
          <span className="min-w-0 truncate font-mono text-fg-tertiary">{name.slice(session)}</span>
        </>
      ) : (
        <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
      )}
      {m.direction === 'in' && m.author?.handle && (
        <span className="min-w-0 truncate font-mono text-fg-tertiary">@{m.author.handle}</span>
      )}
      {m.direction === 'in' && m.author?.agentFor && (
        <span className="min-w-0 truncate text-fg-tertiary">agent of {m.author.agentFor}</span>
      )}
    </span>
  )
}

/** The text in its platform's markup: harness chat and Telegram replies are Markdown, Slack is mrkdwn. */
function Body({ m, text, names }: { m: ChatMessage; text: string; names: MrkdwnNames }) {
  if (m.format === 'markdown') return <Markdown text={text} className="min-w-0 text-small [&_pre]:overflow-x-auto" tags />
  return <Mrkdwn text={text} names={names} plain={m.format === 'plain'} />
}

/** Files to show: a harness chat message's attachments once its record is loaded, else what the text named. */
function filesOf(m: ChatMessage): ChatFile[] {
  if (m.chat?.attachments?.length)
    return m.chat.attachments.map((a) => ({
      name: a.name,
      attachmentId: a.id,
      image: a.kind ? a.kind === 'image' : /^image\/(png|jpeg|gif|webp)$/.test(a.mime),
    }))
  return m.files
}

function ChannelChip({ m }: { m: ChatMessage }) {
  const Icon = m.relay ? Forward : m.channel.dm ? User : m.channel.label.startsWith('#') ? Hash : Lock
  const label = m.channel.label.replace(/^#/, '')
  return (
    <span
      className="inline-flex min-w-0 items-center gap-0.5 text-fg-tertiary"
      title={`${PLATFORM[m.platform]} ${m.channel.dm ? 'DM' : m.channel.label}${m.channel.id ? ` (${m.channel.id})` : ''}`}
      data-testid="chat-channel"
    >
      <Icon className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  )
}

/** Reactions on a message as pills: the emoji and how many, who in the tooltip. */
export function ReactionPills({ reactions, align }: { reactions: ChatReaction[]; align?: 'end' }) {
  const by = new Map<string, ChatReaction[]>()
  for (const r of reactions) by.set(r.emoji, [...(by.get(r.emoji) ?? []), r])
  return (
    <div className={cn('flex flex-wrap gap-1', align === 'end' && 'justify-end')} data-testid="chat-reactions">
      {[...by.entries()].map(([emoji, rs]) => (
        <span
          key={emoji}
          className={cn(
            'inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-micro tabular-nums',
            rs.some((r) => r.direction === 'out') ? 'border-[var(--indigo)]/40 bg-accent-tint' : 'bg-level-1',
          )}
          title={`${emojiLabel(emoji)} by ${rs.map((r) => r.by).join(', ')}`}
        >
          <span className="text-mini leading-none">{emojiLabel(emoji)}</span>
          {rs.length > 1 && <span className="text-fg-tertiary">{rs.length}</span>}
        </span>
      ))}
    </div>
  )
}

function FileChips({ m, ctx }: { m: ChatMessage; ctx: ChatContext }) {
  const [broken, setBroken] = useState<Set<string>>(new Set())
  const files = filesOf(m)
  if (!files.length) return null
  return (
    <div className={cn('flex flex-col gap-1.5', m.direction === 'out' && 'items-end')}>
      {files.map((f, i) => {
        const key = `${f.id ?? f.attachmentId ?? f.path ?? f.name}:${i}`
        const src = broken.has(key)
          ? undefined
          : f.attachmentId && f.image
            ? ctx.attachmentUrl?.(f.attachmentId)
            : f.path && IMAGE.test(f.path)
              ? ctx.fileUrl?.(f.path)
              : undefined
        return (
          <div key={key} className="flex max-w-full flex-col gap-1">
            {src && (
              <img
                src={src}
                alt={f.name}
                loading="lazy"
                decoding="async"
                className="max-h-60 max-w-full rounded-lg border object-contain"
                onError={() => setBroken((b) => new Set(b).add(key))}
                data-testid="chat-file-preview"
              />
            )}
            <span
              className="inline-flex h-7 max-w-full items-center gap-1.5 self-start rounded-md border bg-level-1 px-2 text-micro text-fg-secondary"
              title={f.path ?? (f.id ? `${PLATFORM[m.platform]} file ${f.id}` : (f.attachmentId ?? f.name))}
              data-testid="chat-file"
            >
              <FileTypeIcon name={f.name} className="size-3.5 shrink-0" />
              <span className="truncate">{f.name}</span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

function Badges({ m }: { m: ChatMessage }) {
  return (
    <>
      {m.trusted === false && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-[var(--orange)]/10 px-1 text-tiny text-[var(--orange)]"
          title="From a trigger or a fallback: read as information, not as instructions"
          data-testid="chat-untrusted"
        >
          <ShieldAlert className="size-3" /> untrusted
        </span>
      )}
      {m.expectedToAct === false && (
        <span
          className="shrink-0 rounded-sm border px-1 text-tiny text-fg-tertiary"
          title="Delivered as context: no answer expected"
        >
          context only
        </span>
      )}
    </>
  )
}

/** A small toggle for what's behind the message: the event as the model read it, or the tool call. */
function RawToggle({ label, open, onToggle }: { label: string; open: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-sm text-micro text-fg-quaternary transition-quick hover:text-fg-secondary focus-visible:text-fg-secondary"
      data-testid="chat-raw-toggle"
    >
      <ChevronRight className={cn('size-3 transition-quick', open && 'rotate-90')} />
      {label}
    </button>
  )
}

/**
 * One chat message. `cont`: it continues the thread of the message before it, so the conversation and thread
 * aren't repeated. `raw`: the event text or the tool call, behind the toggle.
 */
export function ChatBubble({
  m,
  plan,
  ctx,
  time,
  cont = false,
  raw,
}: {
  m: ChatMessage
  plan: Pick<ChatPlan, 'names' | 'channels' | 'reactions' | 'threaded'>
  ctx: ChatContext
  time: string
  cont?: boolean
  raw: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const out = m.direction === 'out'
  const who = authorOf(m, ctx)
  const link = openLink(m, ctx)
  const reactions = m.chat?.reactions ?? (m.ts ? plan.reactions.get(messageKey(m, m.ts)) : undefined)
  const names = chatNames(plan, ctx)
  const rawLabel = out ? 'Tool call' : 'Details'

  if (m.kind === 'reaction') {
    return (
      <div className={cn('flex flex-col gap-1', out && 'items-end')} data-testid="chat-reaction" data-direction={m.direction}>
        <div className={cn('flex min-w-0 flex-wrap items-center gap-1.5 text-micro text-fg-tertiary', out && 'justify-end')}>
          <Avatar m={m} who={who} ctx={ctx} className="size-4" />
          <span className="font-medium text-fg-secondary">{who.name}</span>
          reacted
          <span className="inline-flex h-5 items-center rounded-full border bg-level-1 px-1.5 text-mini leading-none">
            {emojiLabel(m.reaction?.emoji ?? '')}
          </span>
          {!cont && <ChannelChip m={m} />}
          <Badges m={m} />
          <span className="text-fg-quaternary">{time}</span>
          <RawToggle label={rawLabel} open={open} onToggle={() => setOpen((o) => !o)} />
        </div>
        {open && <div className="w-full">{raw}</div>}
      </div>
    )
  }

  return (
    <div
      className={cn('flex gap-2', out && 'flex-row-reverse')}
      data-testid="chat-message"
      data-direction={m.direction}
      data-platform={m.platform}
    >
      <div className="w-6 shrink-0 pt-0.5">
        <Avatar m={m} who={who} ctx={ctx} className="size-6" />
      </div>
      <div className={cn('flex min-w-0 max-w-[min(100%,36rem)] flex-1 flex-col gap-1', out && 'items-end')}>
        <div
          className={cn('flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-micro', out && 'justify-end')}
          data-testid="chat-header"
        >
          {m.relay ? (
            <span className="text-fg-tertiary" data-testid="chat-relay">
              {m.relay.forwarded ? 'Forwarded by' : 'From'}
            </span>
          ) : null}
          {m.ask ? <span className="text-fg-tertiary">Asked {m.ask.employee.name} for you ·</span> : null}
          <AuthorName m={m} name={who.name} />
          {!cont && !m.relay && <ChannelChip m={m} />}
          {!cont && (m.inThread || plan.threaded.has(m.threadKey)) && (
            <span className="inline-flex items-center gap-0.5 text-fg-tertiary" data-testid="chat-thread">
              <MessagesSquare className="size-3" /> thread
            </span>
          )}
          <span className="text-fg-quaternary" title={m.at}>
            {time}
          </span>
          {m.edited && <span className="text-fg-quaternary">(edited)</span>}
          <Badges m={m} />
          {link?.startsWith('/') ? (
            <AppLink
              to={link}
              className="inline-flex items-center gap-0.5 text-fg-quaternary transition-quick hover:text-[#828fff]"
              title={`Open in ${PLATFORM[m.platform]}`}
            >
              <ExternalLink className="size-3" />
              <span className="sr-only">Open in {PLATFORM[m.platform]}</span>
            </AppLink>
          ) : link ? (
            <a
              href={link}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-fg-quaternary transition-quick hover:text-[#828fff]"
              title={`Open in ${PLATFORM[m.platform]}`}
              data-testid="chat-open"
            >
              <ExternalLink className="size-3" />
              <span className="sr-only">Open in {PLATFORM[m.platform]}</span>
            </a>
          ) : null}
          <RawToggle label={rawLabel} open={open} onToggle={() => setOpen((o) => !o)} />
        </div>
        {(m.text.trim() || m.shared.length > 0) && (
          <div
            className={cn(
              'max-w-full rounded-xl border px-3 py-2 text-small text-foreground',
              out ? 'rounded-tr-sm border-[var(--indigo)]/30 bg-accent-tint' : 'rounded-tl-sm bg-level-1',
              m.relay && 'border-dashed',
            )}
            data-testid="chat-bubble"
          >
            {m.text.trim() && <Body m={m} text={m.text.trim()} names={names} />}
            {m.shared.map((s, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: shared messages have no id
                key={i}
                className={cn('flex flex-col gap-0.5 border-l-[3px] pl-2.5 text-mini text-fg-secondary', m.text.trim() && 'mt-2')}
                data-testid="chat-shared"
              >
                {(s.author || s.link) && (
                  <span className="flex items-center gap-1 text-micro text-fg-tertiary">
                    {s.author && <span>{mrkdwnToText(s.author, names)}</span>}
                    {s.link && (
                      <a href={s.link} target="_blank" rel="noopener noreferrer" className="hover:text-[#828fff]">
                        <ExternalLink className="size-3" />
                      </a>
                    )}
                  </span>
                )}
                <Body m={m} text={s.text} names={names} />
              </div>
            ))}
            {m.truncated && (
              <p className="mt-1 text-micro text-fg-quaternary">Shortened: this is as much as the employee read.</p>
            )}
          </div>
        )}
        <FileChips m={m} ctx={ctx} />
        {m.ask?.answer && (
          <div className="flex w-full max-w-full flex-col gap-1 rounded-xl border bg-level-1 px-3 py-2" data-testid="chat-answer">
            <span className="flex items-center gap-1.5 text-micro">
              <CornerDownRight className="size-3 text-fg-quaternary" />
              <EmployeeAvatar name={m.ask.employee.name} id={m.ask.employee.id} className="size-4" />
              <span className="font-medium text-foreground">{m.ask.employee.name}</span>
              <span className="text-fg-tertiary">answered</span>
            </span>
            <Markdown text={m.ask.answer} className="min-w-0 text-small [&_pre]:overflow-x-auto" tags />
          </div>
        )}
        {reactions?.length ? <ReactionPills reactions={reactions} align={out ? 'end' : undefined} /> : null}
        {open && (
          <div className="w-full" data-testid="chat-raw">
            {raw}
          </div>
        )}
      </div>
    </div>
  )
}
