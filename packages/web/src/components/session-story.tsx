import type { ApiEntry, Run, SessionDetail, SessionPlace, SessionStartedFrom } from '@mp/api'
import { TERMINAL_RUN_STATES } from '@mp/api'
import {
  Clock,
  FileText,
  GitBranch,
  GitFork,
  GitPullRequest,
  Hash,
  Inbox,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
  MousePointerClick,
  User,
  Zap,
} from 'lucide-react'
import { Link } from 'react-router'
import { SessionArtifacts } from '@/components/artifacts.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import type { ChatPlan } from '@/lib/chat-messages.ts'
import { hrefFor } from '@/lib/doclinks.ts'
import { agoPhrase, formatCostOf, formatDateTime, formatMs, formatTokens, unpriced } from '@/lib/format.ts'
import { type PlaceKind, requestText, statusSentence, wherePhrase } from '@/lib/session-story.ts'
import { STATUS, type StatusKey } from '@/lib/status.ts'
import { cn } from '@/lib/utils.ts'

const PLACE_ICON: Record<PlaceKind, LucideIcon> = {
  channel: Hash,
  dm: User,
  schedule: Clock,
  system: Zap,
  intake: Inbox,
  session: GitFork,
  procedure: ListChecks,
  manual: MousePointerClick,
}

/** Who asked which employee, and where: "Ana Novak asked Billing Bot in #billing", or "Billing Bot · from Linear". */
export function WhoAsked({
  requester,
  employee,
  place,
  startedFrom,
  className,
}: {
  requester?: { name: string } | undefined
  employee: { name: string }
  place?: SessionPlace | undefined
  startedFrom?: SessionStartedFrom | undefined
  className?: string
}) {
  return (
    <span className={cn('min-w-0', className)} data-testid="who-asked">
      {requester ? (
        <>
          <span className="text-fg-secondary">{requester.name}</span> asked{' '}
          <span className="text-fg-secondary">{employee.name}</span>{' '}
        </>
      ) : (
        <>
          <span className="text-fg-secondary">{employee.name}</span>
          {' · '}
        </>
      )}
      <PlaceText place={place} startedFrom={startedFrom} />
    </span>
  )
}

/** Where the work came in, with its icon: "in Slack #billing", "on a schedule". */
export function PlaceText({ place, startedFrom }: { place?: SessionPlace | undefined; startedFrom?: SessionStartedFrom }) {
  const where = wherePhrase(place, startedFrom)
  const Icon = PLACE_ICON[where.kind]
  return (
    <span className="whitespace-nowrap">
      <Icon className="mr-1 inline size-3 align-[-2px] text-fg-quaternary" aria-hidden />
      {where.text}
    </span>
  )
}

/** The requester's picture with the employee's over its corner; the employee's alone when nobody asked. */
export function AvatarPair({
  requester,
  employee,
  size = 'size-5',
}: {
  requester?: { id: string; name: string } | undefined
  employee: { id: string; name: string }
  size?: string
}) {
  return (
    <span className="relative flex shrink-0 items-center">
      {requester && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span data-testid="session-requester" className="flex">
              <PersonAvatar name={requester.name} contactId={requester.id} className={size} />
            </span>
          </TooltipTrigger>
          <TooltipContent>Asked by {requester.name}</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={cn('flex rounded-[6px]', requester && '-ml-1.5 ring-2 ring-background group-hover:ring-secondary')}>
            <EmployeeAvatar name={employee.name} id={employee.id} className={size} />
          </span>
        </TooltipTrigger>
        <TooltipContent>{employee.name}</TooltipContent>
      </Tooltip>
    </span>
  )
}

/** A thing the session made (`outcome.produced`): a merge request, a branch, a file. */
function ProducedCard({ text }: { text: string }) {
  const Icon = /\bMR\b|merge request|!\d+|pull request|PR #/i.test(text)
    ? GitPullRequest
    : /\bbranch\b/i.test(text)
      ? GitBranch
      : FileText
  return (
    <div
      className="flex min-w-0 items-center gap-2 rounded-xl border bg-level-1 px-3 py-2 text-mini text-fg-secondary"
      data-testid="produced-card"
    >
      <Icon className="size-4 shrink-0 text-fg-tertiary" />
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
    </div>
  )
}

/** How long the employee worked on it: its runs' time added up (a live run up to now). */
export function workTime(runs: Run[] | undefined, now: number = Date.now()): string | null {
  let ms = 0
  for (const r of runs ?? []) {
    if (!r.data.startedAt) continue
    const end = r.data.endedAt ? Date.parse(r.data.endedAt) : TERMINAL_RUN_STATES.includes(r.data.state) ? null : now
    if (end !== null) ms += Math.max(0, end - Date.parse(r.data.startedAt))
  }
  return ms >= 1000 ? formatMs(ms) : null
}

/**
 * The top of a session's page, in words: who asked the employee for what and where, how it stands, what came out
 * of it (merge requests, branches, files, artifacts, conversations), the people involved, and what it took.
 */
export function SessionSummary({
  d,
  status,
  runs,
  history,
  plan,
  live,
}: {
  d: SessionDetail
  status: StatusKey
  runs?: Run[] | undefined
  history?: ApiEntry[] | undefined
  plan?: Pick<ChatPlan, 'messages'> | undefined
  live: boolean
}) {
  const s = d.session.data
  const request = history && plan ? requestText(history, plan) : undefined
  const lastRun = runs?.[0]
  const sentence = statusSentence(status, {
    outcome: d.outcome,
    lastActivityAt: lastRun && lastRun.updatedAt > d.session.updatedAt ? lastRun.updatedAt : d.session.updatedAt,
  })
  const waiting = d.outcome?.waitingFor ?? []
  const produced = d.outcome?.produced ?? []
  const people = new Map<string, string>()
  if (d.requester) people.set(d.requester.id, d.requester.name)
  for (const l of d.links)
    if (l.record.kind === 'contact') {
      const data = l.record.data as { name?: string; kind?: string }
      if (data.kind !== 'ai') people.set(l.record.id, data.name ?? l.record.id)
    }
  const took = workTime(runs)
  return (
    <section className="mb-6" data-testid="session-summary">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-mini" data-testid="session-outcome">
        <StatusIcon status={status} />
        <span className="font-medium" style={{ color: STATUS[status].color }} data-testid="summary-status">
          {sentence.lead}
        </span>
        {waiting
          .filter((w) => !sentence.lead.includes(w))
          .map((w) => (
            <span key={w} className="text-fg-tertiary" data-testid="waiting-for">
              · Waiting for {w}
            </span>
          ))}
      </div>
      <h2 className="text-title3 font-semibold text-foreground">{s.title}</h2>
      <div className="mt-2 flex min-w-0 items-start gap-2 text-mini text-fg-tertiary [&>span:first-child]:mt-px">
        <AvatarPair requester={d.requester} employee={d.employee} />
        <span className="min-w-0">
          <WhoAsked requester={d.requester} employee={d.employee} place={d.place} />
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-fg-quaternary"> · {agoPhrase(d.session.createdAt)}</span>
            </TooltipTrigger>
            <TooltipContent>Started {formatDateTime(d.session.createdAt)}</TooltipContent>
          </Tooltip>
        </span>
      </div>
      {request && (
        <blockquote
          className="mt-3 line-clamp-4 border-l-2 border-input pl-3 text-small text-fg-secondary"
          data-testid="session-request"
          title={request.text}
        >
          {request.text}
        </blockquote>
      )}
      {sentence.rest && (
        <div className="mt-3 rounded-xl border bg-level-1 px-3 py-2 text-mini" data-testid="summary-outcome">
          <span className="text-fg-tertiary">{status === 'failed' ? 'What went wrong: ' : 'Last result: '}</span>
          <span className="text-fg-secondary">{sentence.rest}</span>
        </div>
      )}
      {(produced.length > 0 || d.threads.length > 0) && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2" data-testid="session-produced">
          {produced.map((p) => (
            <ProducedCard key={p} text={p} />
          ))}
          {d.threads.map((t) => (
            <Link
              key={t.threadId}
              to={`/chat/${t.channelId}/${t.threadId}`}
              className="flex min-w-0 items-center gap-2 rounded-xl border bg-level-1 px-3 py-2 text-mini text-fg-secondary transition-quick hover:bg-secondary hover:text-foreground"
            >
              <MessagesSquare className="size-4 shrink-0 text-fg-tertiary" />
              <span className="min-w-0 truncate">{t.title}</span>
            </Link>
          ))}
        </div>
      )}
      <div className="mt-3 empty:hidden">
        <SessionArtifacts sessionId={d.session.id} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-fg-quaternary" data-testid="summary-facts">
        {people.size > 0 && (
          <span className="flex items-center gap-1.5">
            <span className="flex -space-x-1.5">
              {[...people].map(([id, name]) => (
                <Tooltip key={id}>
                  <TooltipTrigger asChild>
                    <Link to={hrefFor('contact', id)} className="flex rounded-full ring-2 ring-background">
                      <PersonAvatar name={name} contactId={id} className="size-5" />
                    </Link>
                  </TooltipTrigger>
                  <TooltipContent>{name}</TooltipContent>
                </Tooltip>
              ))}
            </span>
            {people.size === 1 ? [...people.values()][0] : `${people.size} people`}
          </span>
        )}
        {took && <span>{live ? `Working for ${took} so far` : `Worked for ${took}`}</span>}
        {d.tokens.calls > 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="tabular-nums" data-testid="summary-cost">
                {unpriced(d.tokens) ? `${formatTokens(d.tokens.total)} tokens` : formatCostOf(d.tokens)}
              </span>
            </TooltipTrigger>
            <TooltipContent className="font-mono text-micro">
              {formatTokens(d.tokens.total)} tokens · {d.tokens.calls} model calls
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </section>
  )
}
