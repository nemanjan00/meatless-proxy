import type { ApiEvent, ApiRecord, Json } from '@mp/api'
import { Check, ChevronDown, ChevronsUpDown } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Field, Segmented, errorText } from '@/components/knowledge-ui.tsx'
import { PickedChip } from '@/components/new-procedure-dialog.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { TermHint } from '@/components/term.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { formatNumber, timeAgo } from '@/lib/format.ts'
import { CONCEPTS, eventLabel, sourceLabel } from '@/lib/glossary.ts'
import { eventTitle } from '@/lib/routing.ts'
import {
  type BuiltMatch,
  buildMatch,
  CATALOGUE,
  choiceFor,
  type EventChoice,
  matchesEvent,
  type ScopeSpec,
  type ScopeValue,
  seenScopes,
  sourceChoice,
  suggestName,
} from '@/lib/trigger-catalogue.ts'
import { cn } from '@/lib/utils.ts'

/** What a new trigger starts from: the source and type of an event that matched nothing, say. */
export interface TriggerDraft {
  source?: string
  type?: string
  employeeId?: string
}

/** How many past events the preview replays the trigger on. */
export const PREVIEW_EVENTS = 200
/** The preview's window. */
const PREVIEW_DAYS = 7

/** `field = value` lines as a trigger's `where`: values are JSON when they parse (`2`, `true`, `null`), else text. */
export function parseFilterLines(text: string): { where: Record<string, Json>; bad: string[] } {
  const where: Record<string, Json> = {}
  const bad: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const m = /^([\w.-]+)\s*=\s*(.*)$/.exec(line)
    if (!m) {
      bad.push(line)
      continue
    }
    const [, field, value] = m as unknown as [string, string, string]
    let v: Json = value
    try {
      v = JSON.parse(value) as Json
    } catch {
      v = value
    }
    where[field] = v
  }
  return { where, bad }
}

type Then = 'intake' | 'session' | 'fork'

const hasGlob = (s: string) => /[*?]/.test(s)

/**
 * A picker for what narrows a trigger (a channel, a project, a team, a person): the values its integration lists
 * or past events carried, searchable, and whatever is typed when the list doesn't have it.
 */
function ScopePicker({
  spec,
  value,
  onChange,
  options,
  onSearch,
}: {
  spec: ScopeSpec
  value: ScopeValue | null
  onChange(v: ScopeValue | null): void
  options: ScopeValue[]
  /** Server-side search (GitLab's projects), called as the query changes. */
  onSearch?(q: string): void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const typed = q.trim()
  const free = spec.kind !== 'chat-channel'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          role="combobox"
          aria-expanded={open}
          aria-label={spec.label}
          className="h-8 w-full justify-between px-2.5 font-normal"
        >
          <span className={cn('truncate', !value && 'text-fg-tertiary')}>{value?.label ?? spec.placeholder}</span>
          <ChevronsUpDown className="text-fg-tertiary" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] p-0">
        <Command>
          <CommandInput
            placeholder={free ? `Search or type a ${spec.label.toLowerCase()}…` : `Search ${spec.label.toLowerCase()}s…`}
            value={q}
            onValueChange={(v) => {
              setQ(v)
              onSearch?.(v)
            }}
          />
          <CommandList>
            <CommandEmpty>{free ? 'Type it in to use it.' : 'Nothing found.'}</CommandEmpty>
            <CommandGroup>
              {spec.optional && (
                <CommandItem
                  value={`any ${spec.placeholder}`}
                  onSelect={() => {
                    onChange(null)
                    setOpen(false)
                  }}
                >
                  <Check className={cn(value ? 'opacity-0' : 'opacity-100')} />
                  {spec.placeholder}
                </CommandItem>
              )}
              {options.map((o) => (
                <CommandItem
                  key={o.value}
                  value={`${o.label} ${o.value}`}
                  onSelect={() => {
                    onChange(o)
                    setOpen(false)
                  }}
                >
                  <Check className={cn(value?.value === o.value ? 'opacity-100' : 'opacity-0')} />
                  <span className="truncate">{o.label}</span>
                </CommandItem>
              ))}
              {free && typed && !options.some((o) => o.value === typed || o.label === typed) && (
                <CommandItem
                  value={`use ${typed}`}
                  onSelect={() => {
                    onChange({ value: typed, label: typed })
                    setOpen(false)
                  }}
                >
                  <Check className="opacity-0" />
                  Use “{typed}”
                </CommandItem>
              )}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/** What the trigger would have caught in the last week: a count and a few examples. */
function Preview({
  match,
  events,
  loading,
  ready,
}: {
  match: BuiltMatch
  events: ApiEvent[] | undefined
  loading: boolean
  ready: boolean
}) {
  if (!ready) return null
  const hits = (events ?? []).filter((e) => matchesEvent(match, e))
  const capped = (events?.length ?? 0) >= PREVIEW_EVENTS
  return (
    <div className="rounded-lg border bg-level-1 px-3 py-2" data-testid="trigger-preview" aria-live="polite">
      {loading && !events ? (
        <p className="text-micro text-fg-tertiary">Looking at the last {PREVIEW_DAYS} days…</p>
      ) : (
        <>
          <p className="text-micro text-fg-secondary">
            {hits.length === 0
              ? `Nothing like this came in over the last ${PREVIEW_DAYS} days. It will still fire when one does.`
              : `Would have fired ${capped ? 'at least ' : ''}${formatNumber(hits.length)} ${hits.length === 1 ? 'time' : 'times'} in the last ${PREVIEW_DAYS} days${capped ? ` (of the latest ${PREVIEW_EVENTS} events)` : ''}.`}
          </p>
          {hits.length > 0 && (
            <ul className="mt-1.5 flex flex-col gap-0.5">
              {hits.slice(0, 3).map((e) => (
                <li key={e.id} className="flex min-w-0 items-center gap-2 text-micro">
                  <span className="min-w-0 flex-1 truncate text-fg-tertiary" title={e.data.type}>
                    {eventTitle(e) ?? eventLabel(e.data.type)}
                  </span>
                  <span className="shrink-0 text-fg-quaternary">{timeAgo(e.data.receivedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

/**
 * "New trigger" (admins), as a builder: where events come from (the integrations the employee has set up), what
 * happens there in words, what narrows it (a channel, a project, a team, a person, picked from the integration's
 * lists or past events), and what the employee does then: let its intake decide, always run in one session, or
 * start a separate session from one each time. Raw filters stay under Advanced. A live preview replays the match on
 * the last week's events. Saved as a `trigger` record; API field names are unchanged.
 */
export function NewTriggerDialog({
  open,
  onOpenChange,
  draft,
  sources = [],
  onCreated,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  draft?: TriggerDraft
  /**
   * Source and type pairs seen lately. An integration's events arrive as `integration:<name>`; a deployment that
   * still gets them over MCP (`mcp:<name>`) and never the other way has its triggers match what it gets.
   */
  sources?: { source: string; type: string }[]
  onCreated(trigger: ApiRecord): void
}) {
  const api = useApi()
  const { employees, currentId } = useEmployees()
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [employeeId, setEmployeeId] = useState('')
  const [srcKey, setSrcKey] = useState('slack')
  const [evKey, setEvKey] = useState('posted')
  const [scope, setScope] = useState<ScopeValue | null>(null)
  const [customSource, setCustomSource] = useState('')
  const [customType, setCustomType] = useState('')
  const [then, setThen] = useState<Then>('intake')
  const [session, setSession] = useState<{ id: string; label: string } | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [filters, setFilters] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [projectQuery, setProjectQuery] = useState('')
  const [fromDraft, setFromDraft] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when it opens
  useEffect(() => {
    if (!open) return
    const listed = choiceFor(draft?.source, draft?.type)
    setFromDraft(!!draft?.source)
    if (listed) {
      setSrcKey(listed.source)
      setEvKey(listed.event)
      setCustomSource('')
      setCustomType('')
    } else if (draft?.source) {
      setSrcKey('custom')
      setEvKey('custom')
      setCustomSource(draft.source)
      setCustomType(draft.type ?? '')
    } else {
      setSrcKey('slack')
      setEvKey('posted')
      setCustomSource('')
      setCustomType('')
    }
    setName('')
    setNameTouched(false)
    setEmployeeId(draft?.employeeId ?? currentId ?? employees[0]?.id ?? '')
    setScope(null)
    setFilters('')
    setAdvanced(false)
    setThen('intake')
    setSession(null)
    setError(null)
  }, [open])
  // Opened before the employees loaded: pick one once they are in.
  useEffect(() => {
    if (open && !employeeId && (currentId ?? employees[0]?.id)) setEmployeeId(currentId ?? employees[0]!.id)
  }, [open, employeeId, currentId, employees])

  // The integrations this employee has set up: the sources it can wait for.
  const setup = useLoad(
    (a) => (open && employeeId ? a.employeeIntegrations(employeeId).catch(() => null) : Promise.resolve(null)),
    [open, employeeId],
  )
  const connected = useMemo(
    () => new Set((setup.data?.integrations ?? []).filter((i) => i.enabled && i.state !== 'not_set_up').map((i) => i.name)),
    [setup.data],
  )
  // Without a draft, start from the first integration it has (or harness chat) once its setup is known.
  useEffect(() => {
    if (!setup.data || fromDraft) return
    const cur = sourceChoice(srcKey)
    if (cur?.integration && !connected.has(cur.key)) {
      const first = CATALOGUE.find((c) => c.integration && connected.has(c.key)) ?? sourceChoice('chat')!
      setSrcKey(first.key)
      setEvKey(first.events[0]!.key)
      setScope(null)
    }
  }, [setup.data, connected, srcKey, fromDraft])
  const choices = CATALOGUE.filter((c) => !c.integration || connected.has(c.key) || c.key === srcKey)
  const src = sourceChoice(srcKey) ?? CATALOGUE[0]!
  const ev: EventChoice = src.events.find((e) => e.key === evKey) ?? src.events[0]!
  const custom = src.key === 'custom'
  const seen = new Set(sources.map((x) => x.source))
  const viaMcp = !custom && src.integration && !seen.has(src.source) && seen.has(`mcp:${src.key}`)
  const source = custom ? customSource.trim() : viaMcp ? `mcp:${src.key}` : src.source
  const type = custom ? customType.trim() : ev.type

  // The last week's events of this source and type: the preview, and the channels, projects and teams seen.
  const since = useMemo(() => new Date(Date.now() - PREVIEW_DAYS * 86_400_000).toISOString(), [])
  const past = useLoad(
    (a) =>
      open && source
        ? a
            .listEvents({
              ...(hasGlob(source) ? {} : { source }),
              ...(type && !hasGlob(type) ? { type } : {}),
              since,
              limit: PREVIEW_EVENTS,
            })
            .then((p) => p.items)
        : Promise.resolve([] as ApiEvent[]),
    [open, source, type, since],
  )
  const chats = useLoad(
    (a) => (open && ev.scope?.kind === 'chat-channel' ? a.channels() : Promise.resolve([])),
    [open, ev.scope?.kind],
  )
  const gitlab = useLoad(
    (a) =>
      open && ev.scope?.kind === 'gitlab-project' && connected.has('gitlab') && employeeId
        ? a.gitlabProjects(employeeId, { search: projectQuery, perPage: 20 }).catch(() => null)
        : Promise.resolve(null),
    [open, ev.scope?.kind, connected, employeeId, projectQuery],
  )
  const scopeOptions = useMemo<ScopeValue[]>(() => {
    if (!ev.scope) return []
    const seen = seenScopes(ev.scope.kind, past.data ?? [])
    const listed: ScopeValue[] =
      ev.scope.kind === 'chat-channel'
        ? (chats.data ?? [])
            .filter((c) => !c.channel.data.dm)
            .map((c) => ({ value: c.channel.id, label: `#${c.channel.data.name}` }))
        : ev.scope.kind === 'gitlab-project'
          ? (gitlab.data?.projects ?? []).map((p) => ({ value: p.path, label: p.path }))
          : []
    const out = [...listed]
    for (const s of seen) if (!out.some((o) => o.value === s.value)) out.push(s)
    return out
  }, [ev.scope, past.data, chats.data, gitlab.data])

  const extra = parseFilterLines(filters)
  const match = buildMatch(source, type, ev.scope && scope ? { kind: ev.scope.kind, value: scope.value } : null, extra.where)
  const suggested = suggestName(src, ev, scope)
  const shownName = nameTouched ? name : suggested || name

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    const finalName = shownName.trim()
    if (!finalName) return setError('Give it a name people will recognise, e.g. “Failed pipeline on main”.')
    if (!employeeId) return setError('Pick the employee whose work this is.')
    if (!source || !type) return setError('Say which events it takes: a source and an event type (globs like task.* work).')
    if (ev.scope && !ev.scope.optional && !scope) return setError(`Pick the ${ev.scope.label.toLowerCase()} it’s about.`)
    if (extra.bad.length) return setError(`Filters are one “field = value” per line: “${extra.bad[0]}” isn't.`)
    if (then !== 'intake' && !session) return setError('Pick the session that handles these events.')
    setBusy(true)
    setError(null)
    try {
      const rec = await api.createRecord('trigger', {
        name: finalName,
        employeeId,
        enabled: true,
        priority: 0,
        match: match as unknown as Json,
        target: then !== 'intake' && session ? { type: 'session', sessionId: session.id } : { type: 'router' },
        fork: then === 'fork',
        mode: then === 'intake' ? 'ephemeral' : 'continuing',
        fired: 0,
      })
      toast(`${finalName} was added`)
      onCreated(rec)
      onOpenChange(false)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const employeeName = employees.find((x) => x.id === employeeId)?.data.name ?? 'the employee'
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-h-[92svh] gap-4 overflow-y-auto sm:max-w-[580px]" data-testid="new-trigger-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">New trigger</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            When something happens in a tool the employee is connected to, the trigger sends it to the employee.
          </DialogDescription>
        </DialogHeader>
        <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
          <Field id="nt-employee" label="Employee">
            <Select value={employeeId || undefined} onValueChange={setEmployeeId}>
              <SelectTrigger id="nt-employee" size="sm" aria-label="Employee" className="h-8 w-full">
                <SelectValue placeholder="Pick an employee" />
              </SelectTrigger>
              <SelectContent>
                {employees.map((x) => (
                  <SelectItem key={x.id} value={x.id}>
                    <EmployeeAvatar name={x.data.name} className="size-3.5" />
                    {x.data.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <Field id="nt-from" label="In">
              <Select
                value={srcKey}
                onValueChange={(v) => {
                  setSrcKey(v)
                  setEvKey(sourceChoice(v)?.events[0]?.key ?? '')
                  setScope(null)
                }}
              >
                <SelectTrigger id="nt-from" size="sm" aria-label="Where from" className="h-8 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((c) => (
                    <SelectItem key={c.key} value={c.key}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {!custom && (
              <Field id="nt-event" label="When">
                <Select
                  value={ev.key}
                  onValueChange={(v) => {
                    setEvKey(v)
                    setScope(null)
                  }}
                >
                  <SelectTrigger id="nt-event" size="sm" aria-label="What happens" className="h-8 w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {src.events.map((x) => (
                      <SelectItem key={x.key} value={x.key}>
                        {x.phrase}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </div>
          {setup.data && choices.filter((c) => c.integration).length === 0 && (
            <p className="text-micro text-fg-tertiary">
              {employeeName} isn’t connected to Slack, GitLab, Linear or GitHub yet: set them up on its page, or name a source
              under “Something else”.
            </p>
          )}
          {custom && (
            <div className="grid grid-cols-2 gap-3">
              <Field id="nt-source" label="Source" hint="e.g. webhook">
                <Input
                  id="nt-source"
                  value={customSource}
                  onChange={(e) => setCustomSource(e.target.value)}
                  className="font-mono text-micro"
                />
              </Field>
              <Field id="nt-type" label="Event type" hint="e.g. task.*">
                <Input
                  id="nt-type"
                  value={customType}
                  onChange={(e) => setCustomType(e.target.value)}
                  className="font-mono text-micro"
                />
              </Field>
            </div>
          )}
          {ev.scope && (
            <Field id="nt-scope" label={ev.scope.label} hint={ev.scope.optional ? 'optional' : undefined}>
              {ev.scope.kind === 'person' ? (
                <Input
                  id="nt-scope"
                  value={scope?.value ?? ''}
                  placeholder={ev.scope.placeholder}
                  onChange={(e) => setScope(e.target.value ? { value: e.target.value, label: e.target.value } : null)}
                />
              ) : (
                <ScopePicker
                  spec={ev.scope}
                  value={scope}
                  onChange={setScope}
                  options={scopeOptions}
                  {...(ev.scope.kind === 'gitlab-project' ? { onSearch: setProjectQuery } : {})}
                />
              )}
            </Field>
          )}
          <div className="flex flex-col gap-1">
            <span className="text-micro font-medium text-fg-secondary">Then</span>
            <Segmented
              label="Then"
              value={then}
              onChange={(v) => setThen(v as Then)}
              options={[
                {
                  value: 'intake',
                  label: 'Let the employee decide',
                  hint: `${employeeName}’s ${CONCEPTS.intake.label.toLowerCase()} reads each one and decides what to do.`,
                },
                { value: 'session', label: 'Always run in one session', hint: CONCEPTS.ongoing.explain },
                { value: 'fork', label: 'A separate session each time', hint: CONCEPTS.fork.explain },
              ]}
            />
            {then !== 'intake' && (
              <div className="mt-1 flex flex-col gap-1">
                <span className="flex items-center gap-1 text-micro text-fg-tertiary">
                  {then === 'session' ? 'The session' : 'Start each one from'}{' '}
                  <TermHint concept={then === 'session' ? 'ongoing' : 'fork'} />
                </span>
                {session ? (
                  <PickedChip label={session.label} onClear={() => setSession(null)} clearLabel="Pick another session" />
                ) : (
                  <RecordPicker
                    kinds={['session']}
                    placeholder="Find a session…"
                    onPick={(o) => setSession({ id: o.id, label: o.label })}
                  />
                )}
              </div>
            )}
          </div>
          <Field id="nt-name" label="Name">
            <Input
              id="nt-name"
              value={shownName}
              onChange={(e) => {
                setName(e.target.value)
                setNameTouched(true)
              }}
              placeholder="Failed pipeline on main"
            />
          </Field>
          <Preview match={match} events={past.data} loading={past.loading} ready={!!source && !!type} />
          <div>
            <button
              type="button"
              onClick={() => setAdvanced(!advanced)}
              aria-expanded={advanced}
              className="flex items-center gap-1 text-micro text-fg-tertiary hover:text-foreground"
            >
              <ChevronDown className={cn('size-3.5 transition-transform', !advanced && '-rotate-90')} />
              Advanced
            </button>
            {advanced && (
              <div className="mt-2 flex flex-col gap-2 rounded-lg border p-3">
                <p className="font-mono text-micro break-all text-fg-tertiary" data-testid="trigger-raw-match">
                  source {source ? `${source} (${sourceLabel(source)})` : '—'} · type {type || '—'}
                  {match.where ? ` · where ${JSON.stringify(match.where)}` : ''}
                  {match.filter !== undefined ? ` · filter ${JSON.stringify(match.filter)}` : ''}
                </p>
                <Field id="nt-filters" label="Filters" hint="optional, one field = value per line">
                  <Textarea
                    id="nt-filters"
                    value={filters}
                    onChange={(e) => setFilters(e.target.value)}
                    placeholder={'payload.branch = main\npayload.team = PAY'}
                    className="min-h-16 font-mono text-micro"
                  />
                </Field>
              </div>
            )}
          </div>
          {error && (
            <p className="text-micro text-[var(--status-failed)]" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              Add trigger
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
