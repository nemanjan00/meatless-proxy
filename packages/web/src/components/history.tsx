import type { ApiEntry, AssistantContent, EventEntryContent, PointerContent, SummaryContent, ToolResultContent } from '@mp/api'
import {
  Bookmark,
  Braces,
  ChevronRight,
  CircleAlert,
  CornerDownRight,
  FileSymlink,
  LoaderCircle,
  MessageSquare,
  Radio,
  ShieldAlert,
  Terminal,
  Undo2,
  Wrench,
} from 'lucide-react'
import { type ReactNode, useCallback, useState } from 'react'
import { ChatBubble, type ChatContext } from '@/components/chat-bubble.tsx'
import { SourceIcon } from '@/components/event-parts.tsx'
import { FileTypeIcon } from '@/components/file-icon.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { EventName, SourceName } from '@/components/term.tsx'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { type ChatPlan, planChat } from '@/lib/chat-messages.ts'
import { clockOrDate, duration, formatDateTime, formatTokens, pluralize } from '@/lib/format.ts'
import {
  describeWork,
  errorLine,
  errorTitle,
  failed,
  GAP_MS,
  gapPhrase,
  outputOf,
  type ProducedFile,
  producedFiles,
  type Segment,
  segmentHistory,
  type WorkCall,
} from '@/lib/history-steps.ts'
import { cn } from '@/lib/utils.ts'

/**
 * A session's history as a timeline: messages, tool calls collapsed to one
 * line (expand for arguments and output), summaries and pointers marked.
 */
export interface TimelineItem {
  entry: ApiEntry
  /** For assistant entries: results of its tool calls, by call id. */
  results?: Map<string, ApiEntry>
}

/** A tool call made from inside a code.run cell (code mode): recorded beside the history, under its cell's call. */
export const isNestedCall = (e: ApiEntry) => e.meta.aside === true && typeof e.meta.nestedIn === 'string'

/** The calls code.run cells made, by the id of the code.run call, in call order. */
export function nestedCalls(entries: ApiEntry[]): Map<string, ApiEntry[]> {
  const by = new Map<string, ApiEntry[]>()
  const seen = new Set<string>()
  for (const e of entries) {
    if (!isNestedCall(e) || seen.has(e.id)) continue
    seen.add(e.id)
    const key = e.meta.nestedIn as string
    by.set(key, [...(by.get(key) ?? []), e])
  }
  for (const list of by.values()) list.sort((a, b) => Number(a.meta.nestedSeq ?? 0) - Number(b.meta.nestedSeq ?? 0))
  return by
}

/** Pairs tool results with the assistant entry that made the calls, so each call renders once with its output. */
export function pairToolResults(entries: ApiEntry[]): TimelineItem[] {
  const items: TimelineItem[] = []
  // A result belongs to the nearest earlier assistant entry that made a call with its id.
  const pending = new Map<string, TimelineItem>()
  for (const e of entries) {
    // Calls from code show under their code.run call (`nestedCalls`), not as entries of their own.
    if (isNestedCall(e)) continue
    if (e.kind === 'assistant') {
      const item: TimelineItem = { entry: e, results: new Map() }
      for (const c of (e.content as unknown as AssistantContent).toolCalls ?? []) pending.set(c.id, item)
      items.push(item)
    } else if (e.kind === 'tool_result' || (e.kind === 'pointer' && (e.content as unknown as PointerContent).toolCallId)) {
      // A pointer standing for an offloaded result pairs with its call like the result would.
      const callId =
        e.kind === 'tool_result'
          ? (e.content as unknown as ToolResultContent).toolCallId
          : (e.content as unknown as PointerContent).toolCallId!
      const owner = pending.get(callId)
      if (owner) {
        owner.results!.set(callId, e)
        pending.delete(callId)
      } else items.push({ entry: e })
    } else items.push({ entry: e })
  }
  return items
}

function Row({
  icon,
  label,
  time,
  children,
  className,
}: {
  icon: ReactNode
  label: ReactNode
  time: string
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('group relative flex gap-3 py-2', className)}>
      <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border bg-background text-fg-tertiary [&_svg]:size-3">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-micro text-fg-tertiary">
          <span className="min-w-0 truncate">{label}</span>
          <span className="ml-auto shrink-0 text-fg-quaternary opacity-0 transition-quick group-hover:opacity-100">{time}</span>
        </div>
        {children}
      </div>
    </div>
  )
}

/** A chat message's row: the platform's mark on the rail, or a dot when it continues the thread above it. */
function ChatRow({ source, cont, children }: { source: string; cont: boolean; children: ReactNode }) {
  return (
    <div className={cn('relative flex gap-3', cont ? 'pt-0.5 pb-2' : 'py-2')} data-testid="chat-row">
      <div className="relative z-10 mt-1 flex size-5 shrink-0 items-center justify-center">
        {cont ? (
          <span className="size-1.5 rounded-full bg-fg-quaternary/60" />
        ) : (
          <span className="flex size-5 items-center justify-center rounded-full border bg-background [&_svg]:size-3">
            <SourceIcon source={source} />
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

function Output({ value }: { value: unknown }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return (
    <pre className="max-h-72 overflow-auto rounded-md border bg-level-2 p-2 font-mono text-micro whitespace-pre-wrap text-fg-secondary [overflow-wrap:anywhere]">
      {text}
    </pre>
  )
}

function ToolCall({
  call,
  result,
  nested,
}: {
  call: { id: string; name: string; arguments: string }
  result?: ApiEntry
  /** Tool calls its code made (code.run, code mode). */
  nested?: ApiEntry[]
}) {
  const [open, setOpen] = useState(false)
  const offloaded = result?.kind === 'pointer' ? (result.content as unknown as PointerContent) : undefined
  const r = offloaded ? undefined : (result?.content as unknown as ToolResultContent | undefined)
  let args: unknown = call.arguments
  try {
    args = JSON.parse(call.arguments)
  } catch {
    // keep the raw string
  }
  const argText =
    typeof args === 'object' && args
      ? Object.entries(args as Record<string, unknown>)
          .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(', ')
      : String(args)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 text-left font-mono text-micro text-fg-secondary hover:text-foreground"
        data-testid="tool-call"
      >
        <ChevronRight className={cn('size-3 shrink-0 text-fg-quaternary transition-quick', open && 'rotate-90')} />
        <Wrench className="size-3 shrink-0 text-fg-tertiary" />
        <span className="shrink-0">{call.name}</span>
        <span className="min-w-0 truncate text-fg-quaternary">({argText})</span>
        {nested?.length ? (
          <span
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-sans text-fg-quaternary"
            data-testid="nested-count"
          >
            <Braces className="size-3" />
            {nested.length} {nested.length === 1 ? 'call' : 'calls'} from code
          </span>
        ) : null}
        {offloaded ? (
          <span
            className={cn('shrink-0 font-sans text-fg-quaternary', !nested?.length && 'ml-auto')}
            data-testid="offloaded-result"
          >
            offloaded
          </span>
        ) : r ? (
          <span
            className={cn(
              'shrink-0 font-sans',
              !nested?.length && 'ml-auto',
              r.isError ? 'text-[var(--red)]' : 'text-fg-quaternary',
            )}
          >
            {r.isError ? 'error' : 'ok'}
          </span>
        ) : (
          <span className={cn('shrink-0 font-sans text-[var(--yellow)]', !nested?.length && 'ml-auto')}>running</span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 mb-2 flex flex-col gap-1.5 pl-4">
        <div className="text-micro text-fg-quaternary">Arguments</div>
        <Output value={args} />
        {nested?.length ? (
          <>
            <div className="text-micro text-fg-quaternary">Calls from its code (the model sees only the cell's output)</div>
            <div className="flex flex-col border-l pl-2" data-testid="nested-calls">
              {nested.map((n) => {
                const c = n.content as unknown as ToolResultContent
                return (
                  <ToolCall
                    key={n.id}
                    call={{ id: c.toolCallId, name: c.name, arguments: JSON.stringify(n.meta.args ?? {}) }}
                    result={n}
                  />
                )
              })}
            </div>
          </>
        ) : null}
        {r && (
          <>
            <div className="text-micro text-fg-quaternary">Output</div>
            <Output value={r.output} />
          </>
        )}
        {offloaded && (
          <>
            <div className="text-micro text-fg-quaternary">
              {result?.meta.automatic
                ? 'Too big to keep in the context: the model sees this preview'
                : 'Offloaded: the model sees'}
            </div>
            <Output value={offloaded.text} />
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

function Reasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex items-center gap-1 text-micro text-fg-quaternary hover:text-fg-tertiary">
        <ChevronRight className={cn('size-3 transition-quick', open && 'rotate-90')} />
        Reasoning
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="mt-1 border-l-2 pl-3 text-mini text-fg-tertiary italic">{text}</p>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function TimelineEntry({
  item,
  onShowBranch,
  nested,
  chat,
  chatContext = {},
  friendly = false,
}: {
  item: TimelineItem
  onShowBranch?: (entryId: string) => void
  /** Tool calls made from code.run cells, by the code.run call's id. */
  nested?: Map<string, ApiEntry[]>
  /** The history's chat messages (`planChat`); without it, this entry's own. */
  chat?: ChatPlan
  /** What the page knows for chat messages: the employee, people, the Slack workspace. */
  chatContext?: ChatContext
  /** Labels in words (the history's friendly view): Linear · Task assigned, not mcp:linear · task.assigned. */
  friendly?: boolean
}) {
  const e = item.entry
  const time = clockOrDate(e.createdAt)
  const plan = chat ?? planChat([item], chatContext.chat)
  const usage = e.meta.usage as { input: number; output: number; cached: number } | undefined
  switch (e.kind) {
    case 'system':
      return (
        <Row icon={<Terminal />} label="System" time={time}>
          <p className="line-clamp-2 text-mini text-fg-tertiary">{(e.content as { text: string }).text}</p>
        </Row>
      )
    case 'user':
      return (
        <Row icon={<MessageSquare />} label={friendly ? 'Message' : 'Input'} time={time}>
          <div className="mt-1 rounded-lg border bg-level-1 px-3 py-2 text-small text-foreground">
            {(e.content as { text: string }).text}
          </div>
        </Row>
      )
    case 'event': {
      const c = e.content as unknown as EventEntryContent
      const m = plan.messages.get(e.id)
      if (m)
        return (
          <ChatRow source={c.source} cont={plan.continues.has(e.id)}>
            <ChatBubble
              m={m}
              plan={plan}
              ctx={chatContext}
              time={time}
              cont={plan.continues.has(e.id)}
              raw={
                <div className="flex flex-col gap-1">
                  <div className="font-mono text-micro text-fg-quaternary">
                    {c.source} · {c.type} · as the employee read it
                  </div>
                  <Output value={c.text} />
                </div>
              }
            />
          </ChatRow>
        )
      return (
        <Row
          icon={<Radio />}
          label={
            <span className="flex items-center gap-1.5">
              {friendly ? (
                <>
                  <SourceName source={c.source} /> · <EventName type={c.type} />
                </>
              ) : (
                <>
                  <span className="font-mono">{c.source}</span> · {c.type}
                </>
              )}
              {!c.trusted && (
                <span className="inline-flex items-center gap-0.5 rounded-sm bg-[var(--orange)]/10 px-1 text-tiny text-[var(--orange)]">
                  <ShieldAlert className="size-3" /> untrusted
                </span>
              )}
              {!c.expectedToAct && <span className="rounded-sm border px-1 text-tiny">context only</span>}
            </span>
          }
          time={time}
        >
          <p className="mt-0.5 text-mini text-fg-secondary">{c.text}</p>
        </Row>
      )
    }
    case 'assistant': {
      const c = e.content as unknown as AssistantContent
      return (
        <Row
          icon={<CornerDownRight />}
          label={
            <span>
              Assistant
              {usage && (
                <span className="ml-2 text-fg-quaternary tabular-nums">
                  {formatTokens(usage.input)} in · {formatTokens(usage.output)} out ·{' '}
                  {Math.round((usage.cached / Math.max(1, usage.input)) * 100)}% cached
                </span>
              )}
            </span>
          }
          time={time}
        >
          <div className="mt-0.5 flex flex-col gap-1">
            {c.reasoning && <Reasoning text={c.reasoning} />}
            {c.text && <Markdown text={c.text} className="text-small" tags />}
            {(c.toolCalls ?? []).map((call) => {
              const result = item.results?.get(call.id)
              const tool = <ToolCall key={call.id} call={call} result={result} nested={nested?.get(call.id)} />
              if (!plan.messages.has(call.id)) return tool
              return (
                <div key={call.id} className={cn(plan.continues.has(call.id) ? 'pt-0.5' : 'py-1')}>
                  <CallBubble item={item} callId={call.id} plan={plan} ctx={chatContext} nested={nested} />
                </div>
              )
            })}
          </div>
        </Row>
      )
    }
    case 'tool_result': {
      const c = e.content as unknown as ToolResultContent
      return (
        <Row icon={<Wrench />} label={<span className="font-mono">{c.name}</span>} time={time}>
          <Output value={c.output} />
        </Row>
      )
    }
    case 'summary': {
      const c = e.content as unknown as SummaryContent
      return (
        <Row icon={<Undo2 />} label="Summary" time={time}>
          <div className="mt-1 rounded-lg border border-[var(--indigo)]/30 bg-accent-tint px-3 py-2" data-testid="summary-entry">
            <div className="mb-1 flex items-center gap-2 text-micro text-[#828fff]">
              {e.meta.automatic === true ? (
                <span data-testid="auto-compaction">
                  Compacted automatically near the context limit: the full history is kept
                </span>
              ) : e.meta.op === 'compact' ? (
                'Compacted: the full history is kept'
              ) : typeof e.meta.collapsedEntries === 'number' ? (
                <span data-testid="collapsed-stretch">
                  Collapsed {e.meta.collapsedEntries} {e.meta.collapsedEntries === 1 ? 'entry' : 'entries'}
                  {typeof e.meta.collapsedToolCalls === 'number' && e.meta.collapsedToolCalls > 0
                    ? ` (${e.meta.collapsedToolCalls} tool ${e.meta.collapsedToolCalls === 1 ? 'call' : 'calls'})`
                    : ''}
                  : the detailed branch is kept
                </span>
              ) : (
                'Rewound: the detailed branch is kept'
              )}
              {onShowBranch && c.replacesTip && (
                <button type="button" className="ml-auto hover:underline" onClick={() => onShowBranch(c.replacesTip)}>
                  Show branch
                </button>
              )}
            </div>
            <p className="text-mini text-fg-secondary">{c.text}</p>
          </div>
        </Row>
      )
    }
    case 'pointer': {
      const c = e.content as unknown as PointerContent
      return (
        <Row icon={<FileSymlink />} label={friendly ? 'Set aside' : 'Pointer'} time={time}>
          <div className="mt-1 rounded-lg border border-dashed px-3 py-2" data-testid="pointer-entry">
            <div className="mb-1 flex items-center gap-2 text-micro text-fg-tertiary">
              <Bookmark className="size-3" />
              Offloaded{c.doc?.chapter ? ` to “${c.doc.chapter}”` : ''}
              {onShowBranch && (
                <button type="button" className="ml-auto text-[#828fff] hover:underline" onClick={() => onShowBranch(c.original)}>
                  Show original
                </button>
              )}
            </div>
            <p className="text-mini text-fg-secondary">{c.text}</p>
          </div>
        </Row>
      )
    }
    default:
      return (
        <Row icon={<Terminal />} label={e.kind} time={time}>
          <Output value={e.content} />
        </Row>
      )
  }
}

/** A message the employee posted with a tool call, as a chat bubble; the call itself is behind its Tool call toggle. */
function CallBubble({
  item,
  callId,
  plan,
  ctx,
  nested,
}: {
  item: TimelineItem
  callId: string
  plan: ChatPlan
  ctx: ChatContext
  nested?: Map<string, ApiEntry[]>
}) {
  const call = ((item.entry.content as unknown as AssistantContent).toolCalls ?? []).find((c) => c.id === callId)!
  const result = item.results?.get(callId)
  return (
    <ChatBubble
      m={plan.messages.get(callId)!}
      plan={plan}
      ctx={ctx}
      time={clockOrDate(result?.createdAt ?? item.entry.createdAt)}
      cont={plan.continues.has(callId)}
      raw={<ToolCall call={call} result={result} nested={nested?.get(callId)} />}
    />
  )
}

const TECHNICAL_KEY = 'mp.history.technical'

/**
 * Whether the history shows its technical details (every tool call, token counts, raw labels), remembered per
 * viewer in this browser. Off by default: the history folds the work into steps.
 */
export function useTechnicalDetails(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(TECHNICAL_KEY) === '1'
    } catch {
      return false
    }
  })
  const set = useCallback((next: boolean) => {
    setOn(next)
    try {
      if (next) localStorage.setItem(TECHNICAL_KEY, '1')
      else localStorage.removeItem(TECHNICAL_KEY)
    } catch {
      // storage blocked: it holds for this page only
    }
  }, [])
  return [on, set]
}

/** The switch above the history. */
export function TechnicalToggle({ on, onChange }: { on: boolean; onChange(on: boolean): void }) {
  return (
    <label
      htmlFor="history-technical"
      className="flex cursor-pointer items-center gap-2 text-micro text-fg-tertiary hover:text-fg-secondary"
    >
      <Switch id="history-technical" size="sm" checked={on} onCheckedChange={onChange} aria-label="Show technical details" />
      Show technical details
    </label>
  )
}

/** A system entry, folded to one line with a label: the employee's instructions, or a note from vegan. */
function SystemNote({ text, first, time }: { text: string; first: boolean; time: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="group relative flex gap-3 py-1.5">
      <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border bg-background text-fg-tertiary [&_svg]:size-3">
        <Terminal />
      </div>
      <Collapsible open={open} onOpenChange={setOpen} className="min-w-0 flex-1">
        <CollapsibleTrigger
          className="flex w-full min-w-0 items-center gap-1.5 pt-0.5 text-left text-micro text-fg-tertiary hover:text-foreground"
          data-testid="system-note"
        >
          <ChevronRight className={cn('size-3 shrink-0 text-fg-quaternary transition-quick', open && 'rotate-90')} />
          <span className="shrink-0 text-fg-secondary">{first ? 'Instructions' : 'Note'}</span>
          {!open && <span className="min-w-0 truncate text-fg-quaternary">{text}</span>}
          <span className="ml-auto shrink-0 pl-2 text-fg-quaternary opacity-0 transition-quick group-hover:opacity-100">
            {time}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <p className="mt-1 text-mini whitespace-pre-wrap text-fg-tertiary">{text}</p>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

/** What went wrong, said plainly, with the raw error one click away. */
function ErrorCallout({ call }: { call: WorkCall }) {
  const [open, setOpen] = useState(false)
  const output = outputOf(call.result)
  return (
    <div
      className="mt-1 rounded-md border border-[var(--red)]/30 bg-[var(--red)]/5 px-2.5 py-1.5 text-micro"
      data-testid="error-callout"
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 items-start gap-1.5">
          <CircleAlert className="mt-px size-3.5 shrink-0 text-[var(--red)]" />
          <div className="min-w-0 flex-1">
            <span className="text-fg-secondary">{errorTitle(call.call.name, output)}</span>
            <span className="text-fg-tertiary"> · {errorLine(output)}</span>
          </div>
          <CollapsibleTrigger className="shrink-0 text-fg-quaternary hover:text-foreground">
            {open ? 'Hide error' : 'Show error'}
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className="mt-1.5">
          <div className="mb-1 font-mono text-fg-quaternary">{call.call.name}</div>
          <Output value={output} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

/** Files a step made: images and videos previewed, the rest as chips. */
function ProducedFiles({ files, ctx }: { files: ProducedFile[]; ctx: ChatContext }) {
  const [broken, setBroken] = useState<Set<string>>(new Set())
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="produced-files">
      {files.map((f) => {
        const name = f.path.split('/').at(-1)!
        const src = f.image && !broken.has(f.path) ? ctx.fileUrl?.(f.path) : undefined
        const video = f.video && !broken.has(f.path) ? ctx.fileUrl?.(f.path) : undefined
        return (
          <div key={f.path} className="flex max-w-full flex-col gap-1">
            {video && (
              // biome-ignore lint/a11y/useMediaCaption: a silent screen recording has nothing to caption
              <video
                src={video}
                controls
                preload="metadata"
                className="max-h-64 max-w-full rounded-lg border bg-level-1"
                onError={() => setBroken((b) => new Set(b).add(f.path))}
                data-testid="produced-video"
              />
            )}
            {src && (
              <img
                src={src}
                alt={name}
                loading="lazy"
                decoding="async"
                className="max-h-48 max-w-full rounded-lg border object-contain"
                onError={() => setBroken((b) => new Set(b).add(f.path))}
                data-testid="produced-preview"
              />
            )}
            <span
              className="inline-flex h-7 max-w-full items-center gap-1.5 self-start rounded-md border bg-level-1 px-2 text-micro text-fg-secondary"
              title={f.path}
            >
              <FileTypeIcon name={name} className="size-3.5 shrink-0" />
              <span className="truncate">{name}</span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** Tool calls and reasoning between two messages, folded to one line that says what was done. */
function WorkStep({
  seg,
  nested,
  ctx,
  shownFiles,
}: {
  seg: Extract<Segment, { kind: 'work' }>
  nested: Map<string, ApiEntry[]>
  ctx: ChatContext
  /** Files the history already shows (in chat messages), not repeated here. */
  shownFiles: Set<string>
}) {
  const [open, setOpen] = useState(false)
  const running = seg.calls.some((c) => !c.result)
  const errors = seg.calls.filter((c) => failed(c.result))
  const files = producedFiles(seg.calls).filter((f) => !shownFiles.has(f.path))
  const said = seg.calls.length ? describeWork(seg.calls.map((c) => c.call)) : 'Thought it over'
  const took = Date.parse(seg.endAt) - Date.parse(seg.at)
  return (
    <div className="group relative flex gap-3 py-1.5" data-testid="work-step">
      <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border bg-background text-fg-tertiary [&_svg]:size-3">
        {running ? <LoaderCircle className="animate-spin" /> : <Wrench />}
      </div>
      <div className="min-w-0 flex-1">
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger
            className="flex w-full min-w-0 items-start gap-1.5 text-left text-micro text-fg-tertiary hover:text-foreground"
            data-testid="work-summary"
          >
            <ChevronRight className={cn('mt-0.5 size-3 shrink-0 text-fg-quaternary transition-quick', open && 'rotate-90')} />
            <span className="min-w-0 sm:truncate">
              <span className="text-fg-secondary">{running ? 'Working' : 'Worked'}:</span> {said}
            </span>
            <span className="ml-auto shrink-0 pl-2 text-fg-quaternary tabular-nums">
              {seg.calls.length > 0 && pluralize(seg.calls.length, 'step')}
              {took >= 1000 && <span className="max-sm:hidden"> · {duration(seg.at, seg.endAt)}</span>}
            </span>
          </CollapsibleTrigger>
          {errors.map((c) => (
            <ErrorCallout key={c.call.id} call={c} />
          ))}
          {files.length > 0 && <ProducedFiles files={files} ctx={ctx} />}
          <CollapsibleContent className="mt-1 mb-1 flex flex-col gap-1 pl-4" data-testid="work-details">
            {seg.reasoning.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a step's reasoning in order, never reordered
              <Reasoning key={i} text={r} />
            ))}
            {seg.calls.map((c) => (
              <ToolCall key={c.call.id} call={c.call} result={c.result} nested={nested.get(c.call.id)} />
            ))}
          </CollapsibleContent>
        </Collapsible>
      </div>
    </div>
  )
}

/** A line between two moments far apart: "2 hours later · Dec 9, 14:05". */
function TimeGap({ ms, at }: { ms: number; at: string }) {
  return (
    <div className="relative z-10 my-3 flex items-center gap-2 pl-7 text-micro text-fg-quaternary" data-testid="time-gap">
      <span className="h-px flex-1 bg-border" />
      <span>
        {gapPhrase(ms)} · {formatDateTime(at)}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  )
}

/** What the employee said; its answer to a request stands out. */
function Say({ item, answer, name, id }: { item: TimelineItem; answer: boolean; name: string; id?: string }) {
  const c = item.entry.content as unknown as AssistantContent
  return (
    <div className="group relative flex gap-3 py-2" data-testid={answer ? 'answer' : 'say'}>
      <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[6px] bg-background">
        <EmployeeAvatar name={name} id={id} className="size-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-micro text-fg-tertiary">
          <span className="text-fg-secondary">{name}</span>
          {answer && <span className="text-[#828fff]">Answer</span>}
          <span className="ml-auto shrink-0 text-fg-quaternary opacity-0 transition-quick group-hover:opacity-100">
            {clockOrDate(item.entry.createdAt)}
          </span>
        </div>
        {answer ? (
          <div className="mt-1 rounded-xl border border-[var(--indigo)]/30 bg-accent-tint px-3 py-2">
            <Markdown text={c.text ?? ''} className="text-small" tags />
          </div>
        ) : (
          <Markdown text={c.text ?? ''} className="mt-0.5 text-small text-fg-secondary" tags />
        )}
      </div>
    </div>
  )
}

/** The history for people: work folded into steps, the answer emphasised, gaps in time marked. */
function FriendlyTimeline({
  items,
  chat,
  nested,
  runStart,
  runLabel,
  streaming,
  onShowBranch,
  chatContext = {},
}: {
  items: TimelineItem[]
  chat: ChatPlan
  nested: Map<string, ApiEntry[]>
  runStart?: string | null
  runLabel?: ReactNode
  streaming?: { content: string; reasoning: string } | null
  onShowBranch?: (entryId: string) => void
  chatContext?: ChatContext
}) {
  const segments = segmentHistory(items, chat)
  const name = chatContext.employee?.name ?? 'Employee'
  const empId = chatContext.employee?.id
  const shownFiles = new Set<string>()
  for (const m of chat.messages.values()) for (const f of m.files) if (f.path) shownFiles.add(f.path)
  const holds = (s: Segment, id: string) =>
    s.kind === 'work' ? s.entries.some((e) => e.parent === id) : s.item.entry.parent === id
  const startIdx = runStart ? segments.findIndex((s) => holds(s, runStart)) : -1
  const firstSystem = segments.find((s) => s.kind === 'entry' && s.item.entry.kind === 'system')
  return (
    <div className="relative" data-testid="timeline">
      <div className="absolute top-2 bottom-2 left-[9.5px] w-px bg-border" />
      {segments.map((seg, i) => {
        const prev = segments[i - 1]
        const gap = prev ? Date.parse(seg.at) - Date.parse(prev.kind === 'work' ? prev.endAt : prev.at) : 0
        const key = seg.kind === 'work' ? seg.id : seg.kind === 'chat' ? `chat:${seg.callId}` : seg.item.entry.id
        return (
          <div key={key}>
            {gap >= GAP_MS && <TimeGap ms={gap} at={seg.at} />}
            {i === startIdx && (
              <div className="relative z-10 my-2 flex items-center gap-2 pl-7 text-micro text-[var(--yellow)]">
                <span className="h-px flex-1 bg-[var(--yellow)]/30" />
                {runLabel}
                <span className="h-px flex-1 bg-[var(--yellow)]/30" />
              </div>
            )}
            {seg.kind === 'work' ? (
              <WorkStep seg={seg} nested={nested} ctx={chatContext} shownFiles={shownFiles} />
            ) : seg.kind === 'say' ? (
              <Say item={seg.item} answer={seg.answer} name={name} id={empId} />
            ) : seg.kind === 'chat' ? (
              <ChatRow source={chat.messages.get(seg.callId)!.platform} cont={chat.continues.has(seg.callId)}>
                <CallBubble item={seg.item} callId={seg.callId} plan={chat} ctx={chatContext} nested={nested} />
              </ChatRow>
            ) : seg.item.entry.kind === 'system' ? (
              <SystemNote
                text={(seg.item.entry.content as { text: string }).text}
                first={seg === firstSystem}
                time={clockOrDate(seg.at)}
              />
            ) : (
              <TimelineEntry
                item={seg.item}
                onShowBranch={onShowBranch}
                nested={nested}
                chat={chat}
                chatContext={chatContext}
                friendly
              />
            )}
          </div>
        )
      })}
      {streaming && (streaming.content || streaming.reasoning) && (
        <div className="group relative flex gap-3 py-2" data-testid="streaming">
          <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[6px] bg-background">
            <EmployeeAvatar name={name} id={empId} className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-micro text-fg-tertiary">
              <span className="text-fg-secondary">{name}</span> is {streaming.content ? 'writing' : 'thinking'}…
            </div>
            {streaming.content && (
              <p className="stream-caret mt-1 text-small whitespace-pre-wrap text-fg-secondary">{streaming.content}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The full timeline. `runStart` marks where uncommitted run entries begin. By default it reads like a story
 * (`FriendlyTimeline`); `technical` shows every entry as it is, with token counts.
 */
export function Timeline({
  entries,
  aside,
  runStart,
  runLabel,
  streaming,
  onShowBranch,
  chatContext,
  technical = false,
}: {
  entries: ApiEntry[]
  /** Entries beside the history (e.g. the session's entry tree): the calls code.run cells made are shown under them. */
  aside?: ApiEntry[]
  runStart?: string | null
  runLabel?: ReactNode
  streaming?: { content: string; reasoning: string } | null
  onShowBranch?: (entryId: string) => void
  /** What the page knows for chat messages (Slack, Telegram): the employee, people, the Slack workspace. */
  chatContext?: ChatContext
  /** Every entry as it is: each tool call on its own line, reasoning, token counts and raw labels. */
  technical?: boolean
}) {
  const items = pairToolResults(entries)
  const chat = planChat(items, chatContext?.chat)
  const nested = nestedCalls([...(aside ?? []), ...entries])
  if (!technical)
    return (
      <FriendlyTimeline
        items={items}
        chat={chat}
        nested={nested}
        runStart={runStart}
        runLabel={runLabel}
        streaming={streaming}
        onShowBranch={onShowBranch}
        chatContext={chatContext}
      />
    )
  const startIdx = runStart ? items.findIndex((i) => i.entry.parent === runStart) : -1
  return (
    <div className="relative" data-testid="timeline">
      <div className="absolute top-2 bottom-2 left-[9.5px] w-px bg-border" />
      {items.map((it, i) => (
        <div key={it.entry.id}>
          {i === startIdx && (
            <div className="relative z-10 my-2 flex items-center gap-2 pl-7 text-micro text-[var(--yellow)]">
              <span className="h-px flex-1 bg-[var(--yellow)]/30" />
              {runLabel}
              <span className="h-px flex-1 bg-[var(--yellow)]/30" />
            </div>
          )}
          <TimelineEntry item={it} onShowBranch={onShowBranch} nested={nested} chat={chat} chatContext={chatContext} />
        </div>
      ))}
      {streaming && (streaming.content || streaming.reasoning) && (
        <Row icon={<CornerDownRight />} label="Assistant · streaming" time="">
          {streaming.reasoning && <p className="mt-1 text-mini text-fg-quaternary italic">{streaming.reasoning}</p>}
          <p className="stream-caret mt-1 text-small whitespace-pre-wrap text-fg-secondary">{streaming.content}</p>
        </Row>
      )}
    </div>
  )
}
