import type { AssistantPageContext, LiveEvent } from '@mp/api'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useLive } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useFeature } from '@/lib/features.tsx'

/**
 * The dashboard assistant's state in the browser (docs/spec.md#the-dashboard-assistant): whether its
 * sidebar is open (remembered per viewer), the page the person is on (sent with every message), and
 * what the assistant asks the browser to do (`assistant.navigate`: open a page, point at a field).
 */

/** localStorage key of the open/closed state. */
export const ASSISTANT_OPEN_KEY = 'mp.assistant.open'
/** The attribute the assistant points at, and the one it adds while a target is highlighted. */
export const ASSISTANT_TARGET_ATTR = 'data-assistant-target'
export const ASSISTANT_HIGHLIGHT_ATTR = 'data-assistant-highlight'

const readOpen = (): boolean => {
  try {
    return localStorage.getItem(ASSISTANT_OPEN_KEY) === '1'
  } catch {
    return false
  }
}
const writeOpen = (open: boolean) => {
  try {
    localStorage.setItem(ASSISTANT_OPEN_KEY, open ? '1' : '0')
  } catch {}
}

/** Path segments that name a record, by the kind they are: `/employees/emp_…` → `{ employee: 'emp_…' }`. */
const SEGMENT_KINDS: Record<string, string> = {
  employees: 'employee',
  sessions: 'session',
  lineage: 'run',
  contacts: 'contact',
  projects: 'project',
  procedures: 'procedure',
  skills: 'skill',
  memory: 'memory',
  proposals: 'proposal',
  chat: 'channel',
}
const ID_RE = /^[a-z][a-z0-9]*_[0-9A-Za-z]+$/
/** Query parameters that name a selected record (`?trigger=trg_…`, `?session=ses_…`). */
const QUERY_KINDS = ['employee', 'session', 'run', 'trigger', 'event', 'schedule', 'project', 'channel', 'thread', 'environment']

/** The records a URL is about, for the assistant's page context. */
export function selectionFromUrl(pathname: string, search = ''): Record<string, string> {
  const out: Record<string, string> = {}
  const parts = pathname.split('/').filter(Boolean)
  if (parts[0] === 'records' && parts[1] && parts[2] && ID_RE.test(parts[2])) out[parts[1].replace(/[^a-z_]/g, '')] = parts[2]
  const kind = parts[0] ? SEGMENT_KINDS[parts[0]] : undefined
  if (kind && parts[1] && ID_RE.test(parts[1])) out[kind] = parts[1]
  if (parts[0] === 'chat' && parts[2] && ID_RE.test(parts[2])) out.thread = parts[2]
  const q = new URLSearchParams(search)
  for (const k of QUERY_KINDS) {
    const v = q.get(k)
    if (v && ID_RE.test(v) && !out[k]) out[k] = v
  }
  return out
}

/** Scrolls to a `data-assistant-target` (waiting for the page to render it) and marks it for a moment. */
export function highlightTarget(id: string, opts: { timeoutMs?: number; holdMs?: number } = {}): () => void {
  const until = Date.now() + (opts.timeoutMs ?? 4000)
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const tick = () => {
    if (stopped) return
    const el = document.querySelector<HTMLElement>(`[${ASSISTANT_TARGET_ATTR}="${CSS.escape(id)}"]`)
    if (!el) {
      if (Date.now() < until) timer = setTimeout(tick, 100)
      return
    }
    el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
    el.setAttribute(ASSISTANT_HIGHLIGHT_ATTR, '')
    timer = setTimeout(() => el.removeAttribute(ASSISTANT_HIGHLIGHT_ATTR), opts.holdMs ?? 2500)
  }
  tick()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

export interface AssistantState {
  /** Whether the assistant is turned on (Settings → Features). While off it never opens. */
  available: boolean
  open: boolean
  setOpen(open: boolean): void
  toggle(): void
  /** Where the person is now, as sent with a message. */
  page: AssistantPageContext
  /** The title the current page shows (set by `Page`). */
  setTitle(title: string | undefined): void
}

const Ctx = createContext<AssistantState | null>(null)

/** The assistant's state, or null outside the app shell (pages rendered on their own in tests). */
export function useAssistant(): AssistantState | null {
  return useContext(Ctx)
}

/** Tells the assistant the page's title while the page is shown. */
export function usePageTitle(title: string | undefined) {
  const set = useContext(Ctx)?.setTitle
  useEffect(() => {
    if (!set) return
    set(title)
    return () => set(undefined)
  }, [set, title])
}

export function AssistantProvider({ children }: { children: ReactNode }) {
  const available = useFeature('assistant')
  const [openState, setOpenState] = useState(readOpen)
  const open = openState && available
  const [title, setTitle] = useState<string | undefined>(undefined)
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const { me } = useAuth()
  const openRef = useRef(open)
  openRef.current = open
  const stopHighlight = useRef<(() => void) | null>(null)

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next)
    writeOpen(next)
  }, [])
  const availableRef = useRef(available)
  availableRef.current = available
  const toggle = useCallback(() => {
    if (availableRef.current) setOpen(!openRef.current)
  }, [setOpen])

  // ⌘J / Ctrl+J opens and closes it, from anywhere.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        toggle()
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [toggle])

  // The assistant opens pages in tabs where its sidebar is open: the person is looking at it there.
  useLive(
    [me ? (`person:${me.contactId}` as const) : null],
    (e: LiveEvent) => {
      if (e.topic !== 'assistant.navigate' || !openRef.current) return
      const p = e.payload as { path: string; highlight?: string }
      if (typeof p.path !== 'string' || !p.path.startsWith('/') || p.path.startsWith('//')) return
      navigate(p.path)
      stopHighlight.current?.()
      stopHighlight.current = p.highlight ? highlightTarget(p.highlight) : null
    },
    ['assistant.navigate'],
  )
  useEffect(() => () => stopHighlight.current?.(), [])

  const page = useMemo<AssistantPageContext>(() => {
    const selection = selectionFromUrl(pathname, search)
    return {
      path: pathname,
      ...(title ? { title } : {}),
      ...(Object.keys(selection).length ? { selection } : {}),
    }
  }, [pathname, search, title])

  const value = useMemo<AssistantState>(
    () => ({ available, open, setOpen, toggle, page, setTitle }),
    [available, open, setOpen, toggle, page],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
