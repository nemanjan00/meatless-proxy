import {
  type AssistantChange,
  type AssistantItem,
  type AssistantThread,
  type LiveEvent,
  type LiveTopic,
  assistantStarters,
} from '@mp/api'
import { Check, Compass, MessageSquareShare, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Spinner } from '@/components/chat-activity.tsx'
import { Composer } from '@/components/chat-composer.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { AssistantMark, EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useData, useLive, useLoad } from '@/lib/api.tsx'
import { useAssistant } from '@/lib/assistant.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { cn } from '@/lib/utils.ts'

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

const STATUS_TEXT: Record<AssistantChange['status'], string> = {
  pending: 'Waiting for you',
  applied: 'Applied',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
}

/** A change the assistant prepared: what it does, the request, and Confirm / Cancel while it waits. */
export function ChangeCard({ change, onDecided }: { change: AssistantChange; onDecided(c: AssistantChange): void }) {
  const { api } = useData()
  const [busy, setBusy] = useState<'confirm' | 'cancel' | null>(null)
  const decide = async (how: 'confirm' | 'cancel') => {
    setBusy(how)
    try {
      onDecided(how === 'confirm' ? await api.confirmAssistantChange(change.id) : await api.cancelAssistantChange(change.id))
    } catch (e) {
      toast.error(how === 'confirm' ? "Couldn't apply the change" : "Couldn't cancel the change", { description: errText(e) })
    } finally {
      setBusy(null)
    }
  }
  const tone =
    change.status === 'applied'
      ? 'text-[var(--status-completed)]'
      : change.status === 'failed'
        ? 'text-destructive'
        : change.status === 'pending'
          ? 'text-[var(--status-running)]'
          : 'text-fg-tertiary'
  return (
    <div className="rounded-lg border bg-level-1 p-3" data-testid="assistant-change" data-status={change.status}>
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-small text-foreground">{change.summary}</p>
        <span className={cn('shrink-0 text-micro font-medium', tone)}>{STATUS_TEXT[change.status]}</span>
      </div>
      {/* The whole request, query included (it can say what is deleted or where a file goes): never cut. */}
      <p className="mt-1 font-mono text-micro break-all text-fg-tertiary" data-testid="assistant-change-request">
        {change.method} {change.path}
        {change.query && Object.keys(change.query).length ? `?${new URLSearchParams(change.query)}` : ''}
      </p>
      {change.body !== undefined && (
        <details className="mt-1 text-micro text-fg-tertiary">
          <summary className="cursor-pointer select-none">Request body</summary>
          <pre className="mt-1 max-h-40 overflow-auto rounded-md bg-level-2 p-2 font-mono whitespace-pre-wrap">
            {JSON.stringify(change.body, null, 2)}
          </pre>
        </details>
      )}
      {change.result?.message && change.status !== 'applied' && (
        <p className="mt-1 text-micro text-destructive">{change.result.message}</p>
      )}
      {change.status === 'pending' && (
        <div className="mt-2 flex items-center gap-2">
          <Button size="sm" onClick={() => decide('confirm')} disabled={!!busy}>
            <Check /> {busy === 'confirm' ? 'Applying…' : 'Confirm'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => decide('cancel')} disabled={!!busy}>
            Cancel
          </Button>
          <span className="ml-auto text-micro text-fg-quaternary">Applied as you</span>
        </div>
      )}
    </div>
  )
}

type AskItem = Extract<AssistantItem, { type: 'ask' }>
type ReplyItem = Extract<AssistantItem, { type: 'employee_reply' }>

/** A question it asked an employee for the person: who, what, and the thread in their DM. */
export function AskCard({ item }: { item: AskItem }) {
  return (
    <div className="rounded-lg border bg-level-1 p-3" data-testid="assistant-ask" data-status={item.status}>
      <div className="flex items-center gap-2 text-micro text-fg-tertiary">
        <MessageSquareShare className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          Asked <span className="font-medium text-fg-secondary">{item.employee.name}</span> for you
        </span>
        <Link to={item.path} className="doc-link shrink-0">
          Open thread
        </Link>
      </div>
      <p className="mt-1.5 line-clamp-4 text-small whitespace-pre-wrap text-foreground">{item.question}</p>
      {item.status === 'waiting' && (
        <p className="mt-1.5 flex items-center gap-1.5 text-micro text-[var(--status-running)]">
          <Spinner className="size-3" /> Waiting for {item.employee.name}'s reply
        </p>
      )}
    </div>
  )
}

/** An employee's reply to a question it asked: the employee's words, with its avatar and the thread. */
export function EmployeeReply({ item }: { item: ReplyItem }) {
  return (
    <div className="flex gap-2" data-testid="assistant-employee-reply">
      <EmployeeAvatar name={item.employee.name} id={item.employee.id} className="mt-0.5 size-5" />
      <div className="min-w-0 flex-1 rounded-lg border px-3 py-2">
        <div className="mb-1 flex items-center gap-2 text-micro text-fg-tertiary">
          <span className="font-medium text-fg-secondary">{item.employee.name}</span>
          <span>replied</span>
          <Link to={item.path} className="doc-link ml-auto">
            Open thread
          </Link>
        </div>
        <Markdown text={item.text} className="text-small [&_pre]:overflow-x-auto" />
      </div>
    </div>
  )
}

function Item({ item, onDecided }: { item: AssistantItem; onDecided(c: AssistantChange): void }) {
  if (item.type === 'ask') return <AskCard item={item} />
  if (item.type === 'employee_reply') return <EmployeeReply item={item} />
  if (item.type === 'navigate')
    return (
      <div className="flex items-center gap-1.5 text-micro text-fg-tertiary" data-testid="assistant-navigate">
        <Compass className="size-3.5" />
        Opened{' '}
        <Link to={item.path} className="doc-link font-mono">
          {item.path}
        </Link>
      </div>
    )
  if (item.type === 'change') return <ChangeCard change={item.change} onDecided={onDecided} />
  if (item.role === 'user')
    return (
      <div className="flex justify-end" data-testid="assistant-message" data-role="user">
        <div className="max-w-[85%] rounded-lg bg-secondary px-3 py-2 text-small whitespace-pre-wrap text-foreground">
          {item.text}
        </div>
      </div>
    )
  return (
    <div className="flex gap-2" data-testid="assistant-message" data-role="assistant">
      <AssistantMark className="mt-0.5" />
      <Markdown text={item.text} className="min-w-0 flex-1 text-small [&_pre]:overflow-x-auto" />
    </div>
  )
}

const TOPICS: LiveTopic[] = ['model.delta', 'run.state', 'entry.appended', 'assistant.change']

/**
 * The dashboard assistant's sidebar (docs/spec.md#the-dashboard-assistant): the person's conversation,
 * streamed as it is written, the changes it prepared with Confirm / Cancel, starter prompts for the page
 * they are on, and the composer. Every message carries the page context.
 */
export function AssistantPanel({ onClose, className }: { onClose(): void; className?: string }) {
  const { api } = useData()
  const { me, can } = useAuth()
  const assistant = useAssistant()
  const thread = useLoad((a) => a.assistantThread(), [])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [streaming, setStreaming] = useState('')
  const [sending, setSending] = useState<{ text: string; at: number }[]>([])
  const scroller = useRef<HTMLDivElement>(null)
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { reload, setData } = thread

  const data: AssistantThread | undefined = thread.data
  const sid = sessionId ?? data?.sessionId ?? null
  const items = data?.items ?? []
  // Messages sent but not in the thread yet.
  const shownUser = new Set(
    items.filter((i) => i.type === 'message' && i.role === 'user').map((i) => (i as { text: string }).text),
  )
  const optimistic = sending.filter((m) => !shownUser.has(m.text))
  const working = !!data?.working || optimistic.length > 0 || !!streaming

  const reloadSoon = useCallback(() => {
    if (reloadTimer.current) return
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null
      reload()
    }, 150)
  }, [reload])
  useEffect(
    () => () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current)
    },
    [],
  )

  useLive(
    [sid ? (`session:${sid}` as const) : null, me ? (`person:${me.contactId}` as const) : null],
    (e: LiveEvent) => {
      if (e.topic === 'model.delta') {
        const p = e.payload as { sessionId: string; content?: string }
        if (p.sessionId === sid && p.content) setStreaming((s) => s + p.content)
        return
      }
      if (e.topic === 'entry.appended') {
        const p = e.payload as { sessionId: string; entry: { kind: string } }
        if (p.sessionId !== sid) return
        if (p.entry.kind === 'assistant') setStreaming('')
        reloadSoon()
        return
      }
      if (e.topic === 'run.state') {
        const p = e.payload as { sessionId: string; to: string }
        if (p.sessionId !== sid) return
        if (p.to !== 'running' && p.to !== 'queued') setStreaming('')
        reloadSoon()
        return
      }
      if (e.topic === 'assistant.change') reloadSoon()
    },
    TOPICS,
  )

  // Keep the latest in view.
  const count = items.length + optimistic.length
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the conversation grows or streams
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [count, streaming])

  const send = async (text: string) => {
    if (!text) return
    const mine = { text, at: Date.now() }
    setSending((s) => [...s, mine])
    try {
      const r = await api.assistantSend({ text, ...(assistant ? { page: assistant.page } : {}) })
      setSessionId(r.sessionId)
      reload()
    } catch (e) {
      setSending((s) => s.filter((m) => m !== mine))
      toast.error("Couldn't send it to the assistant", { description: errText(e) })
      throw e
    }
  }

  const fresh = async () => {
    try {
      setData(await api.assistantReset())
      setSessionId(null)
      setSending([])
      setStreaming('')
    } catch (e) {
      toast.error("Couldn't start a new conversation", { description: errText(e) })
    }
  }

  const onDecided = (c: AssistantChange) =>
    setData((prev) =>
      prev
        ? { ...prev, items: prev.items.map((i) => (i.type === 'change' && i.change.id === c.id ? { ...i, change: c } : i)) }
        : prev,
    )

  const starters = assistantStarters(assistant?.page.path ?? '/', can('admin'))
  const member = can('member')
  const empty = !thread.loading && !items.length && !optimistic.length

  return (
    <aside
      className={cn('flex h-full min-h-0 flex-col overflow-hidden bg-background', className)}
      aria-label="Assistant"
      data-testid="assistant-panel"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <AssistantMark />
        <h2 className="font-medium text-foreground">Assistant</h2>
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="New conversation" onClick={fresh} className="text-fg-tertiary">
                <RotateCcw />
              </Button>
            </TooltipTrigger>
            <TooltipContent>New conversation</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="Close assistant" onClick={onClose} className="text-fg-tertiary">
                <X />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-1.5">
              Close <Kbd>⌘</Kbd>
              <Kbd>J</Kbd>
            </TooltipContent>
          </Tooltip>
        </div>
      </header>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-3 py-4" data-testid="assistant-thread">
        {thread.error && !data ? (
          <p className="text-micro text-destructive">{thread.error.message}</p>
        ) : empty ? (
          <div className="flex flex-col gap-3">
            <div className="flex gap-2">
              <AssistantMark className="mt-0.5" />
              <p className="text-small text-fg-secondary">
                I can take you anywhere in the app, explain how things work from the docs, change settings you are allowed to
                change, with your confirmation, and ask an AI employee something for you.
              </p>
            </div>
            {member && (
              <div className="flex flex-col items-start gap-1.5 pl-7" data-testid="assistant-starters">
                {starters.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => send(s).catch(() => {})}
                    className="rounded-md border px-2 py-1 text-left text-mini text-fg-secondary transition-quick hover:bg-secondary hover:text-foreground"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {items.map((i) => (
              <Item key={`${i.type}:${i.id}`} item={i} onDecided={onDecided} />
            ))}
            {optimistic.map((m) => (
              <Item
                key={`sending:${m.at}`}
                item={{ type: 'message', id: String(m.at), role: 'user', text: m.text, at: '' }}
                onDecided={onDecided}
              />
            ))}
            {streaming && (
              <Item
                item={{ type: 'message', id: 'streaming', role: 'assistant', text: streaming, at: '' }}
                onDecided={onDecided}
              />
            )}
            {working && !streaming && (
              <div className="flex items-center gap-2 text-micro text-fg-tertiary" role="status" data-testid="assistant-working">
                <Spinner className="size-3.5" /> Thinking…
              </div>
            )}
          </div>
        )}
      </div>
      {member ? (
        <Composer placeholder="Ask the assistant…" onSend={(text) => send(text)} compact className="m-3 mt-0 shrink-0" />
      ) : (
        <p className="border-t px-3 py-3 text-micro text-fg-tertiary">Viewers can read the app but not ask the assistant.</p>
      )}
    </aside>
  )
}
