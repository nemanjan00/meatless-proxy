import type { ApiEvent, EventDetail as Detail } from '@mp/api'
import { ChevronDown, ExternalLink, GitFork, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { CopyButton } from '@/components/copy.tsx'
import { ErrorState, LoadingRows } from '@/components/empty.tsx'
import { OutcomeIcon, SourceIcon, sourceLabel, WhoCell } from '@/components/event-parts.tsx'
import { SubjectLink } from '@/components/links.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useLoad } from '@/lib/api.tsx'
import {
  eventOutcome,
  eventPreview,
  eventText,
  explainRouting,
  OUTCOME_LABEL,
  redactPayload,
  subjectNoun,
  typeLabel,
} from '@/lib/event-explore.ts'
import { eventSubject } from '@/lib/links.ts'
import { formatDateTime, formatNumber, shortId, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/** Events of the same thread shown in the panel. */
export const THREAD_SHOWN = 8

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-2 py-0.5 text-mini">
      <span className="text-micro text-fg-tertiary">{label}</span>
      <span className="min-w-0 text-fg-secondary">{children}</span>
    </div>
  )
}

/**
 * One event: what it said, where it went and why (in words, with the sessions and runs it reached), the other events
 * of its thread, its payload (secret-looking values hidden) and a link to its lineage.
 */
export function EventDetail({
  id,
  reloadKey,
  onClose,
  onSelect,
  onThread,
}: {
  id: string
  reloadKey: number
  onClose(): void
  /** Opens another event (one of the thread's). */
  onSelect(id: string): void
  /** Shows only this subject's events in the list. */
  onThread(subjectKey: string): void
}) {
  const detail = useLoad((a) => a.getEvent(id), [id, reloadKey])
  const e = detail.data?.event
  const subjectKey = e?.data.subject ? `${e.data.subject.system}:${e.data.subject.ref}` : ''
  const thread = useLoad(
    (a) => (subjectKey ? a.listEvents({ subject: subjectKey, limit: THREAD_SHOWN }) : Promise.resolve(null)),
    [subjectKey, reloadKey],
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="event-detail" data-assistant-target="event-detail">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
        {e ? <SourceIcon source={e.data.source} className="size-4" /> : null}
        <h2 className="min-w-0 flex-1 truncate font-medium text-foreground">
          {e ? `${sourceLabel(e.data.source)} · ${typeLabel(e.data.type)}` : 'Event'}
        </h2>
        <Button size="icon-sm" variant="ghost" asChild aria-label="Lineage">
          <Link to={`/lineage/${id}`} title="Lineage: what this event caused">
            <GitFork />
          </Link>
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        {detail.error && !detail.data ? (
          <ErrorState error={detail.error} retry={detail.reload} />
        ) : !detail.data || !e ? (
          <LoadingRows rows={5} />
        ) : (
          <DetailBody
            d={detail.data}
            subjectKey={subjectKey}
            thread={thread.data ?? null}
            onSelect={onSelect}
            onThread={onThread}
          />
        )}
      </div>
    </div>
  )
}

function DetailBody({
  d,
  subjectKey,
  thread,
  onSelect,
  onThread,
}: {
  d: Detail
  subjectKey: string
  thread: { items: ApiEvent[]; total: number } | null
  onSelect(id: string): void
  onThread(key: string): void
}) {
  const e = d.event
  const outcome = eventOutcome(e)
  const text = eventText(e)
  const subject = eventSubject(e)
  const why = useMemo(() => explainRouting(d), [d])
  const [payloadOpen, setPayloadOpen] = useState(false)
  const payload = useMemo(() => JSON.stringify(redactPayload(e.data.payload), null, 2), [e.data.payload])
  const noun = subjectNoun(e.data.subject?.system)
  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-micro text-fg-tertiary">
          {e.data.who && <WhoCell e={e} className="min-w-0" />}
          <span className="ml-auto shrink-0" title={formatDateTime(e.data.receivedAt)}>
            {formatDateTime(e.data.receivedAt)} · {timeAgo(e.data.receivedAt)}
          </span>
        </div>
        {text ? (
          <p className="whitespace-pre-wrap break-words text-small text-foreground" data-testid="event-text">
            {text}
          </p>
        ) : (
          <p className="text-mini text-fg-tertiary">No text: see the payload below.</p>
        )}
        {subject && (
          <div className="flex min-w-0 items-center gap-2 text-micro">
            <span className="shrink-0 text-fg-tertiary">In</span>
            <SubjectLink subject={subject} eventId={e.id} className="min-w-0 truncate" />
          </div>
        )}
      </section>

      <section data-testid="event-routing">
        <SectionTitle className="mb-1.5">Where it went</SectionTitle>
        <div className="rounded-lg border bg-card px-3 py-2">
          <p className="flex items-start gap-2 text-mini text-fg-secondary">
            <OutcomeIcon outcome={outcome} className="mt-0.5" />
            <span>
              <span className="font-medium text-foreground">{OUTCOME_LABEL[outcome]}.</span> {why.summary}
            </span>
          </p>
          {why.lines.length > 0 && (
            <ul className="mt-2 flex flex-col gap-1.5 border-t pt-2">
              {why.lines.map((l, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: deliveries are positional
                <li key={i} className="flex flex-col gap-0.5 text-mini" data-testid="routing-line">
                  <span className="text-fg-secondary">{l.text}</span>
                  {l.sessionId && (
                    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-micro text-fg-tertiary">
                      {d.names?.sessions[l.sessionId]?.employee && (
                        <EmployeeAvatar
                          name={d.names.sessions[l.sessionId]!.employee!.name}
                          id={d.names.sessions[l.sessionId]!.employee!.id}
                          className="size-4"
                        />
                      )}
                      <Link to={`/sessions/${l.sessionId}`} className="min-w-0 truncate text-[#828fff] hover:underline">
                        {l.sessionTitle}
                      </Link>
                      {l.did && <span>· {l.did}</span>}
                      {l.runId && (
                        <Link to={`/lineage/${l.runId}`} className="font-mono hover:text-foreground hover:underline">
                          {shortId(l.runId)}
                        </Link>
                      )}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        {d.runs.length > 0 && (
          <p className="mt-1.5 text-micro text-fg-tertiary">
            Caused {formatNumber(d.runs.length)} run{d.runs.length === 1 ? '' : 's'}:{' '}
            {d.runs.slice(0, 4).map((r, i) => (
              <span key={r.id}>
                {i > 0 && ', '}
                <Link to={`/lineage/${r.id}`} className="font-mono hover:text-foreground hover:underline">
                  {shortId(r.id)}
                </Link>{' '}
                <span className="text-fg-quaternary">{r.data.state}</span>
              </span>
            ))}
          </p>
        )}
      </section>

      {subjectKey && thread && thread.total > 1 && (
        <section data-testid="event-thread">
          <SectionTitle
            className="mb-1.5"
            actions={
              <button type="button" className="text-[#828fff] hover:underline" onClick={() => onThread(subjectKey)}>
                Only this {noun}
              </button>
            }
          >
            This {noun} · {formatNumber(thread.total)} events
          </SectionTitle>
          <ul className="flex flex-col rounded-lg border bg-card py-1">
            {thread.items.map((x) => (
              <li key={x.id}>
                <button
                  type="button"
                  onClick={() => onSelect(x.id)}
                  aria-current={x.id === e.id}
                  className={cn(
                    'flex h-8 w-full items-center gap-2 px-2 text-left text-mini hover:bg-secondary/60',
                    x.id === e.id && 'bg-secondary',
                  )}
                >
                  <OutcomeIcon outcome={eventOutcome(x)} />
                  <span className="w-20 shrink-0 truncate text-micro text-fg-tertiary">{x.data.who?.name ?? '—'}</span>
                  <span className="min-w-0 flex-1 truncate text-fg-secondary">{eventPreview(x) ?? typeLabel(x.data.type)}</span>
                  <span className="shrink-0 text-micro text-fg-quaternary">{timeAgo(x.data.receivedAt)}</span>
                </button>
              </li>
            ))}
          </ul>
          {thread.total > thread.items.length && (
            <button
              type="button"
              className="mt-1 text-micro text-fg-tertiary hover:text-foreground"
              onClick={() => onThread(subjectKey)}
            >
              {formatNumber(thread.total - thread.items.length)} more in this {noun}
            </button>
          )}
        </section>
      )}

      <section>
        <button
          type="button"
          aria-expanded={payloadOpen}
          onClick={() => setPayloadOpen(!payloadOpen)}
          className="mb-1.5 flex items-center gap-1 text-micro font-medium text-fg-tertiary hover:text-foreground"
        >
          <ChevronDown className={cn('size-3.5 transition-transform', !payloadOpen && '-rotate-90')} />
          Payload
          <span className="font-normal text-fg-quaternary">· untrusted input, secrets hidden</span>
        </button>
        {payloadOpen && (
          <div className="relative rounded-lg border bg-level-1">
            <CopyButton value={payload} label="Copy payload" className="absolute top-1 right-1" />
            <pre
              className="max-h-80 overflow-auto whitespace-pre-wrap break-all p-3 pr-8 font-mono text-micro text-fg-secondary"
              data-testid="event-payload"
            >
              {payload}
            </pre>
          </div>
        )}
      </section>

      <section>
        <SectionTitle className="mb-1">Facts</SectionTitle>
        <Fact label="Event">
          <span className="font-mono text-micro">{e.id}</span>
        </Fact>
        <Fact label="Source">
          <span className="font-mono text-micro">
            {e.data.source} · {e.data.type}
          </span>
        </Fact>
        {e.data.dedupeKey && (
          <Fact label="Dedupe key">
            <span className="block truncate font-mono text-micro" title={e.data.dedupeKey}>
              {e.data.dedupeKey}
            </span>
          </Fact>
        )}
        <Fact label="Received">{formatDateTime(e.data.receivedAt)}</Fact>
        <Fact label="Lineage">
          <Link to={`/lineage/${e.id}`} className="inline-flex items-center gap-1 text-[#828fff] hover:underline">
            What this event caused <ExternalLink className="size-3" />
          </Link>
        </Fact>
      </section>
    </div>
  )
}
