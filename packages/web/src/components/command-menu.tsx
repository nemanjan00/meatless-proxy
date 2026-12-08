import type { AppSummary, ChatSearchResult, SessionListItem } from '@mp/api'
import { CirclePause, CirclePlay, ExternalLink, MessageSquare, Moon, Search, Stamp } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { AppIcon } from '@/components/apps.tsx'
import { usePauseAll } from '@/components/kill-switch.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command.tsx'
import { useApi } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { NAV_SHORTCUTS, isTypingTarget, routeForSequence } from '@/lib/shortcuts.ts'
import { sessionStatusKey } from '@/lib/status.ts'

/**
 * ⌘K: jump anywhere and run any action. Pages and actions come first, then sessions and messages that match.
 * Also installs the `G` navigation shortcuts.
 */
export function CommandMenu({
  open,
  onOpenChange,
  onToggleTheme,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  onToggleTheme(): void
}) {
  const navigate = useNavigate()
  const api = useApi()
  const { can } = useAuth()
  const { employees, setCurrentId } = useEmployees()
  const [query, setQuery] = useState('')
  const [sessions, setSessions] = useState<SessionListItem[]>([])
  const [messages, setMessages] = useState<ChatSearchResult[]>([])
  const [apps, setApps] = useState<AppSummary[]>([])
  const pauseAll = usePauseAll()

  // The apps you may open (with an address): "Open app: <name>", once per opening of the menu.
  useEffect(() => {
    if (!open) return
    let live = true
    // Through a promise: a test's partial API without apps just shows none.
    Promise.resolve()
      .then(() => api.listApps())
      .then(
        (list) => live && setApps(list.filter((a) => a.url)),
        () => {},
      )
    return () => {
      live = false
    }
  }, [api, open])

  useEffect(() => {
    let first: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
      if (e.shiftKey && e.key.toLowerCase() === 't') {
        onToggleTheme()
        return
      }
      if (first) {
        const to = routeForSequence(first, e.key)
        first = null
        if (to) {
          e.preventDefault()
          navigate(to)
        }
        return
      }
      if (e.key.toLowerCase() === 'g') {
        first = 'g'
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => (first = null), 1200)
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [navigate, onToggleTheme])

  useEffect(() => {
    if (!open) return
    let live = true
    api.listSessions({ text: query || undefined, limit: 8 }).then(
      (p) => live && setSessions(p.items),
      () => {},
    )
    return () => {
      live = false
    }
  }, [api, open, query])

  // Chat messages, from two characters on (debounced).
  useEffect(() => {
    const q = query.trim()
    if (!open || q.length < 2) {
      setMessages([])
      return
    }
    let live = true
    const t = setTimeout(() => {
      api.searchChat({ text: q, limit: 6 }).then(
        (r) => live && setMessages(r),
        () => {},
      )
    }, 180)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [api, open, query])

  const go = (to: string) => {
    onOpenChange(false)
    navigate(to)
  }
  return (
    <>
      <CommandDialog open={open} onOpenChange={onOpenChange} title="Command menu" description="Jump anywhere or run an action">
        <CommandInput placeholder="Type a command or search…" value={query} onValueChange={setQuery} />
        <CommandList>
          <CommandEmpty>No results.</CommandEmpty>
          <CommandGroup heading="Go to">
            {NAV_SHORTCUTS.map((s) => (
              <CommandItem key={s.to} value={`go ${s.label}`} onSelect={() => go(s.to!)}>
                <Search className="text-fg-tertiary" />
                {s.label}
                <CommandShortcut>{s.keys.join(' ')}</CommandShortcut>
              </CommandItem>
            ))}
            {employees.map((e) => (
              <CommandItem
                key={`page-${e.id}`}
                value={`go employee page ${e.data.name}`}
                onSelect={() => go(`/employees/${e.id}`)}
              >
                <EmployeeAvatar name={e.data.name} className="size-4" />
                {e.data.name}’s page
              </CommandItem>
            ))}
            {can('admin') && (
              <CommandItem value="go proposals review" onSelect={() => go('/proposals')}>
                <Stamp className="text-fg-tertiary" />
                Proposals
              </CommandItem>
            )}
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Actions">
            <CommandItem
              value="toggle theme dark light"
              onSelect={() => {
                // Closed first: the theme's reveal snapshots the page, and the menu shouldn't be in it.
                onOpenChange(false)
                setTimeout(onToggleTheme, 200)
              }}
            >
              <Moon />
              Toggle theme
              <CommandShortcut>⇧ T</CommandShortcut>
            </CommandItem>
            {can('admin') && (
              <>
                <CommandItem
                  value="pause all employees kill switch"
                  onSelect={() => {
                    onOpenChange(false)
                    pauseAll.ask()
                  }}
                >
                  <CirclePause />
                  Pause all employees
                </CommandItem>
                <CommandItem
                  value="resume all employees"
                  onSelect={async () => {
                    onOpenChange(false)
                    await api.resumeAll()
                    toast('All employees resumed')
                  }}
                >
                  <CirclePlay />
                  Resume all employees
                </CommandItem>
              </>
            )}
            {apps.map((a) => (
              <CommandItem
                key={`app-${a.id}`}
                value={`open app ${a.name} ${a.description ?? ''}`}
                onSelect={() => {
                  onOpenChange(false)
                  window.open(a.url!, '_blank', 'noopener,noreferrer')
                }}
              >
                <AppIcon app={a} className="size-4 rounded-[4px] text-[9px]" />
                Open app: {a.name}
                <ExternalLink className="ml-auto text-fg-quaternary" />
              </CommandItem>
            ))}
            {employees.map((e, i) => (
              <CommandItem
                key={e.id}
                value={`switch employee ${e.data.name}`}
                onSelect={() => {
                  setCurrentId(e.id)
                  onOpenChange(false)
                }}
              >
                <EmployeeAvatar name={e.data.name} className="size-4" />
                Switch to {e.data.name}
                <CommandShortcut>⌥ {i + 1}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
          {(sessions.length > 0 || messages.length > 0) && <CommandSeparator />}
          {sessions.length > 0 && (
            <CommandGroup heading="Sessions">
              {sessions.map((s) => (
                <CommandItem
                  key={s.session.id}
                  value={`session ${s.session.data.title} ${s.session.data.slug}`}
                  onSelect={() => go(`/sessions/${s.session.id}`)}
                >
                  <StatusIcon status={sessionStatusKey(s.session.data.status, s.runState)} tooltip={false} />
                  <span className="truncate">{s.session.data.title}</span>
                  <span className="ml-auto truncate text-micro text-fg-tertiary">{s.employee.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {messages.length > 0 && (
            <CommandGroup heading="Messages">
              {messages.map((r) => (
                <CommandItem
                  key={r.message.id}
                  value={`message ${query} ${r.message.data.text} ${r.message.id}`}
                  onSelect={() =>
                    go(
                      `/chat/${r.channel.id}${r.threadId !== r.message.id ? `/${r.threadId}` : ''}?m=${encodeURIComponent(r.message.id)}`,
                    )
                  }
                >
                  <MessageSquare className="text-fg-tertiary" />
                  <span className="min-w-0 truncate">{r.message.data.text.replace(/\s+/g, ' ')}</span>
                  <span className="ml-auto max-w-[35%] shrink-0 truncate text-micro text-fg-tertiary">
                    {r.channel.dm ? r.message.data.author.name : `#${r.channel.name}`}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
      {pauseAll.dialog}
    </>
  )
}
