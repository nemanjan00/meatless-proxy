import {
  type ProjectData,
  SKILL_TEMPLATE,
  type SkillApply,
  type SkillChannel,
  type SkillScope,
  parseSkillMarkdown,
  parseSkillPlace,
} from '@mp/api'
import { FileUp } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Field, Segmented, errorText } from '@/components/knowledge-ui.tsx'
import { selectClass } from '@/components/start-form.tsx'
import { StepsEditor } from '@/components/steps-editor.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'

/** How a channel shows: `#name` when known, else its id, with where it is (unless harness chat). */
export function channelLabel(c: Pick<SkillChannel, 'name' | 'channel' | 'integration'> | null | undefined): string {
  if (!c) return 'a channel'
  const where = c.integration === 'chat' ? '' : ` (${c.integration === 'slack' ? 'Slack' : 'Telegram'})`
  return `${c.name ? `#${c.name}` : c.channel}${where}`
}

const INTEGRATION_LABEL: Record<SkillChannel['integration'], string> = {
  chat: 'Harness chat',
  slack: 'Slack',
  telegram: 'Telegram',
}

/** A channel from the known ones (harness channels, Slack and Telegram channels seen), or a Slack channel id typed in. */
function ChannelChooser({ value, onChange, id }: { value?: string; onChange(place: string): void; id?: string }) {
  const channels = useLoad((a) => a.skillChannels(), [])
  const list = channels.data ?? []
  const [typing, setTyping] = useState(false)
  const known = !value || list.some((c) => c.place === value)
  const typed = typing || (!!channels.data && !known)
  const groups = (['chat', 'slack', 'telegram'] as const)
    .map((integration) => ({ integration, rows: list.filter((c) => c.integration === integration) }))
    .filter((g) => g.rows.length)
  return (
    <div className="flex flex-col gap-1.5">
      {typed ? (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            aria-label="Slack channel id"
            value={value?.startsWith('slack:') ? value.slice('slack:'.length) : ''}
            onChange={(e) => onChange(`slack:${e.target.value.trim().toUpperCase()}`)}
            placeholder="C0123ABCD"
            className="h-8 w-48 font-mono text-micro"
          />
          <Button type="button" size="sm" variant="ghost" onClick={() => setTyping(false)}>
            Pick from the list
          </Button>
        </div>
      ) : (
        <select
          id={id}
          aria-label="Channel"
          value={value ?? ''}
          onChange={(e) => (e.target.value === '__type' ? setTyping(true) : onChange(e.target.value))}
          className={selectClass}
        >
          {!value && <option value="">{channels.data ? 'Pick a channel' : 'Loading channels…'}</option>}
          {groups.map((g) => (
            <optgroup key={g.integration} label={INTEGRATION_LABEL[g.integration]}>
              {g.rows.map((c) => (
                <option key={c.place} value={c.place}>
                  {c.name ? `#${c.name}` : c.channel}
                </option>
              ))}
            </optgroup>
          ))}
          <option value="__type">Another Slack channel, by id…</option>
        </select>
      )}
      {typed && value && !parseSkillPlace(value) && (
        <p className="text-micro text-fg-quaternary">A Slack channel id is capital letters and digits, like C0123ABCD.</p>
      )}
    </div>
  )
}

/**
 * The scope picker: every employee's work, one project's, or one channel's. For a channel, given `onApplyChange`, the
 * "Always apply in this channel" switch.
 */
export function ScopePicker({
  value,
  onChange,
  id,
  apply,
  onApplyChange,
}: {
  value: SkillScope
  onChange(next: SkillScope): void
  id?: string
  apply?: SkillApply
  onApplyChange?(next: SkillApply): void
}) {
  const projects = useLoad((a) => a.listRecords<ProjectData>('project', { orderBy: 'name', dir: 'asc', limit: 200 }), [])
  const list = projects.data?.items ?? []
  return (
    <div className="flex flex-col gap-2">
      <Segmented
        label="Where it applies"
        value={value.type}
        onChange={(type) =>
          onChange(
            type === 'company'
              ? { type }
              : type === 'channel'
                ? { type, ...(value.place ? { place: value.place } : {}) }
                : { type, ...(value.projectId || list[0] ? { projectId: value.projectId ?? list[0]!.id } : {}) },
          )
        }
        options={[
          { value: 'company', label: 'Company-wide', hint: 'Every employee can load it, in any work.' },
          {
            value: 'project',
            label: 'One project',
            hint: 'Offered only in work on that project. A project skill with the same name as a company one replaces it there.',
          },
          {
            value: 'channel',
            label: 'One channel',
            hint: 'Offered only in work in that channel. It replaces a project or company skill with the same name there.',
          },
        ]}
      />
      {value.type === 'project' && (
        <select
          id={id}
          aria-label="Project"
          value={value.projectId ?? ''}
          onChange={(e) => onChange({ type: 'project', projectId: e.target.value })}
          className={selectClass}
        >
          {!value.projectId && <option value="">Pick a project</option>}
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.data.name}
            </option>
          ))}
        </select>
      )}
      {value.type === 'channel' && (
        <ChannelChooser value={value.place} onChange={(place) => onChange({ type: 'channel', place })} id={id} />
      )}
      {value.type === 'channel' && onApplyChange && (
        <div className="flex items-start gap-2 text-mini text-fg-secondary">
          <Switch
            id={`${id ?? 'scope'}-always`}
            checked={apply === 'always'}
            onCheckedChange={(on) => onApplyChange(on ? 'always' : 'offered')}
          />
          <label htmlFor={`${id ?? 'scope'}-always`} className="flex flex-col gap-0.5">
            Always apply in this channel
            <span className="text-micro text-fg-quaternary">
              Its instructions are given to every run working there, instead of waiting to be loaded.
            </span>
          </label>
        </div>
      )}
    </div>
  )
}

/** What the form checks before saving a scope: a picked project, or a valid channel. Null when it's fine. */
export function scopeProblem(scope: SkillScope): string | null {
  if (scope.type === 'project' && !scope.projectId) return 'Pick the project.'
  if (scope.type === 'channel' && !parseSkillPlace(scope.place)) return 'Pick the channel (or type a Slack channel id).'
  return null
}

/**
 * "New skill" (and "Import SKILL.md"): name, what it's for, when to use it, where it applies, and
 * its instructions from a template, with a live preview. Import reads a pasted or uploaded
 * `SKILL.md` into the same form, to check before saving. Opens the new skill when done.
 */
export function NewSkillDialog({
  open,
  onOpenChange,
  importing = false,
  initial,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  /** Start with the SKILL.md box. */
  importing?: boolean
  initial?: { name: string; description: string; whenToUse?: string; body: string; scope?: SkillScope; apply?: SkillApply }
}) {
  const api = useApi()
  const navigate = useNavigate()
  const fileRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [whenToUse, setWhenToUse] = useState('')
  const [scope, setScope] = useState<SkillScope>({ type: 'company' })
  const [apply, setApply] = useState<SkillApply>('offered')
  const [body, setBody] = useState(SKILL_TEMPLATE)
  const [paste, setPaste] = useState('')
  const [showImport, setShowImport] = useState(importing)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ field: 'name' | 'description' | 'scope' | 'form' | 'import'; message: string } | null>(
    null,
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when it opens
  useEffect(() => {
    if (!open) return
    setName(initial ? `${initial.name}-copy` : '')
    setDescription(initial?.description ?? '')
    setWhenToUse(initial?.whenToUse ?? '')
    setScope(initial?.scope ?? { type: 'company' })
    setApply(initial?.apply ?? 'offered')
    setBody(initial?.body ?? SKILL_TEMPLATE)
    setPaste('')
    setShowImport(importing)
    setError(null)
  }, [open])

  const readSkill = (text: string) => {
    const p = parseSkillMarkdown(text)
    if (!p.body.trim()) return setError({ field: 'import', message: "That file is empty: paste a SKILL.md's text." })
    setName(p.name)
    setDescription(p.description)
    setWhenToUse(p.whenToUse)
    setBody(p.body)
    setShowImport(false)
    setError(null)
    toast('Read the SKILL.md', { description: 'Check the fields, pick where it applies, then save.' })
  }

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    if (!name.trim()) return setError({ field: 'name', message: 'Give it a short name, e.g. cut-release.' })
    if (!description.trim()) return setError({ field: 'description', message: 'Say in one line what it helps with.' })
    const problem = scopeProblem(scope)
    if (problem) return setError({ field: 'scope', message: problem })
    setBusy(true)
    setError(null)
    try {
      const k = await api.createSkill({
        name: name.trim(),
        description: description.trim(),
        ...(whenToUse.trim() ? { whenToUse: whenToUse.trim() } : {}),
        body,
        scope,
        ...(scope.type === 'channel' && apply === 'always' ? { apply } : {}),
      })
      toast(`${k.skill.data.name} is ready`, { description: 'Employees see it in their skill list from their next step.' })
      onOpenChange(false)
      navigate(`/skills/${k.skill.id}`)
    } catch (err) {
      const message = errorText(err)
      setError({ field: /already a skill/.test(message) ? 'name' : 'form', message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-h-[92svh] gap-4 overflow-y-auto sm:max-w-[820px]" data-testid="new-skill-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">{showImport ? 'Import a skill' : 'New skill'}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            A skill is know-how for one kind of work. Employees see its name and description, and load the instructions when a
            task calls for them.
          </DialogDescription>
        </DialogHeader>
        {showImport ? (
          <div className="flex min-w-0 flex-col gap-3" data-testid="skill-import">
            <Field
              id="ns-paste"
              label="SKILL.md"
              hint="Front matter with name and description, then the instructions"
              error={error?.field === 'import' ? error.message : null}
            >
              <Textarea
                id="ns-paste"
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                rows={10}
                className="font-mono text-micro"
                placeholder={'---\nname: cut-release\ndescription: Cut a release branch and write the notes.\n---\n\n## Steps\n…'}
              />
            </Field>
            <input
              ref={fileRef}
              type="file"
              accept=".md,text/markdown,text/plain"
              className="hidden"
              aria-label="Upload SKILL.md"
              onChange={async (e) => {
                const f = e.target.files?.[0]
                if (f) readSkill(await f.text())
                e.target.value = ''
              }}
            />
            <DialogFooter className="flex-row flex-wrap sm:justify-between">
              <Button type="button" variant="ghost" size="sm" onClick={() => fileRef.current?.click()}>
                <FileUp /> Upload a file
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setShowImport(false)}>
                  Write one instead
                </Button>
                <Button type="button" size="sm" onClick={() => readSkill(paste)} disabled={!paste.trim()}>
                  Read it
                </Button>
              </div>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-4" noValidate>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
              <Field id="ns-name" label="Name" error={error?.field === 'name' ? error.message : null}>
                <Input id="ns-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="cut-release" />
              </Field>
              <Field
                id="ns-description"
                label="What it helps with"
                hint="One line: employees decide by this"
                error={error?.field === 'description' ? error.message : null}
              >
                <Input
                  id="ns-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Cut a release branch, write the notes and open the deploy merge request."
                />
              </Field>
            </div>
            <Field id="ns-when" label="When to use it" hint="Optional: the situations that call for it">
              <Input
                id="ns-when"
                value={whenToUse}
                onChange={(e) => setWhenToUse(e.target.value)}
                placeholder="Someone asks for a release, or a release train is due."
              />
            </Field>
            <Field label="Where it applies" error={error?.field === 'scope' ? error.message : null}>
              <ScopePicker value={scope} onChange={setScope} id="ns-project" apply={apply} onApplyChange={setApply} />
            </Field>
            <Field id="ns-body" label="Instructions" hint="Markdown; start from the template">
              <StepsEditor
                value={body}
                onChange={setBody}
                onSubmit={() => submit()}
                minHeight="min-h-56"
                id="ns-body"
                label="Instructions (markdown)"
              />
            </Field>
            {error?.field === 'form' && (
              <p role="alert" className="text-micro text-[var(--red)]">
                {error.message}
              </p>
            )}
            <DialogFooter className="flex-row flex-wrap border-t pt-4 sm:justify-between">
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowImport(true)}>
                <FileUp /> Import SKILL.md
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={busy}>
                  {busy ? 'Creating…' : 'Create skill'}
                </Button>
              </div>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
