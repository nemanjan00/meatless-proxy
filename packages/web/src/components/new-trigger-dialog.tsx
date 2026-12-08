import type { ApiRecord, Json } from '@mp/api'
import { type FormEvent, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Field, Segmented, errorText } from '@/components/knowledge-ui.tsx'
import { PickedChip } from '@/components/new-procedure-dialog.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { selectClass } from '@/components/start-form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi } from '@/lib/api.tsx'
import { useEmployees } from '@/lib/employees.tsx'

/** What a new trigger starts from: the source and type of an event that matched nothing, say. */
export interface TriggerDraft {
  source?: string
  type?: string
  employeeId?: string
}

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

/**
 * "New trigger" (admins): when events of a source and type (optionally with field filters) come in, deliver them
 * to the employee's router or into a context session, run there or forked per event. Saved as a `trigger` record.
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
  /** Known `source · type` pairs, suggested in the fields. */
  sources?: { source: string; type: string }[]
  onCreated(trigger: ApiRecord): void
}) {
  const api = useApi()
  const { employees, currentId } = useEmployees()
  const [name, setName] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [source, setSource] = useState('')
  const [type, setType] = useState('')
  const [filters, setFilters] = useState('')
  const [target, setTarget] = useState<'router' | 'session'>('router')
  const [session, setSession] = useState<{ id: string; label: string } | null>(null)
  const [fork, setFork] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when it opens
  useEffect(() => {
    if (!open) return
    setSource(draft?.source ?? '')
    setType(draft?.type ?? '')
    setName(draft?.source ? `${draft.source.replace(/^mcp:/, '')} ${draft.type ?? ''}`.trim() : '')
    setEmployeeId(draft?.employeeId ?? currentId ?? employees[0]?.id ?? '')
    setFilters('')
    setTarget('router')
    setSession(null)
    setFork(false)
    setError(null)
  }, [open])
  // Opened before the employees loaded: pick one once they are in (the select already shows the first).
  useEffect(() => {
    if (open && !employeeId && (currentId ?? employees[0]?.id)) setEmployeeId(currentId ?? employees[0]!.id)
  }, [open, employeeId, currentId, employees])

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    const { where, bad } = parseFilterLines(filters)
    if (!name.trim()) return setError('Give it a name people will recognise, e.g. “Failed pipeline on main”.')
    if (!employeeId) return setError('Pick the employee whose work this is.')
    if (!source.trim() || !type.trim())
      return setError('Say which events it takes: a source and an event type (globs like task.* work).')
    if (bad.length) return setError(`Filters are one “field = value” per line: “${bad[0]}” isn't.`)
    if (target === 'session' && !session) return setError('Pick the session that handles these events.')
    setBusy(true)
    setError(null)
    try {
      const rec = await api.createRecord('trigger', {
        name: name.trim(),
        employeeId,
        enabled: true,
        priority: 0,
        match: { source: source.trim(), type: type.trim(), ...(Object.keys(where).length ? { where } : {}) },
        target: target === 'session' && session ? { type: 'session', sessionId: session.id } : { type: 'router' },
        fork: target === 'session' && fork,
        mode: target === 'router' ? 'ephemeral' : 'continuing',
        fired: 0,
      })
      toast(`${name.trim()} was added`)
      onCreated(rec)
      onOpenChange(false)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const types = [...new Set(sources.filter((s) => !source || s.source === source).map((s) => s.type))]
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-h-[92svh] gap-4 overflow-y-auto sm:max-w-[560px]" data-testid="new-trigger-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">New trigger</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            When an event like this comes in, it goes to the employee: to its router, which decides what to do, or into a context
            session that handles every one of them.
          </DialogDescription>
        </DialogHeader>
        <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
          <Field id="nt-name" label="Name">
            <Input id="nt-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Failed pipeline on main" />
          </Field>
          <Field id="nt-employee" label="Employee">
            <select id="nt-employee" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className={selectClass}>
              {employees.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.data.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="nt-source" label="Source" hint="e.g. mcp:slack">
              <Input
                id="nt-source"
                list="nt-sources"
                value={source}
                onChange={(e) => setSource(e.target.value)}
                className="font-mono text-micro"
              />
              <datalist id="nt-sources">
                {[...new Set(sources.map((s) => s.source))].map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
            <Field id="nt-type" label="Event type" hint="e.g. task.*">
              <Input
                id="nt-type"
                list="nt-types"
                value={type}
                onChange={(e) => setType(e.target.value)}
                className="font-mono text-micro"
              />
              <datalist id="nt-types">
                {types.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
          </div>
          <Field id="nt-filters" label="Filters" hint="optional, one field = value per line">
            <Textarea
              id="nt-filters"
              value={filters}
              onChange={(e) => setFilters(e.target.value)}
              placeholder={'payload.channel = C0TEST0002\npayload.team = PAY'}
              className="min-h-16 font-mono text-micro"
            />
          </Field>
          <Segmented
            label="Where it goes"
            value={target}
            onChange={(v) => setTarget(v as 'router' | 'session')}
            options={[
              { value: 'router', label: 'The employee’s router', hint: 'It reads each event and decides what to do.' },
              { value: 'session', label: 'A context session', hint: 'One session handles every event, with what it learned.' },
            ]}
          />
          {target === 'session' && (
            <div className="flex flex-col gap-2">
              {session ? (
                <PickedChip label={session.label} onClear={() => setSession(null)} clearLabel="Pick another session" />
              ) : (
                <RecordPicker
                  kinds={['session']}
                  placeholder="Find a session…"
                  onPick={(o) => setSession({ id: o.id, label: o.label })}
                />
              )}
              <label htmlFor="nt-fork" className="flex items-center gap-2 text-mini text-fg-secondary">
                <Checkbox id="nt-fork" checked={fork} onCheckedChange={(v) => setFork(v === true)} />
                Fork the session for each event (it stays as it is; each event gets its own copy)
              </label>
            </div>
          )}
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
