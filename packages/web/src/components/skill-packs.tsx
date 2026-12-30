import type { PackNote, SkillListItem, SkillPackInfo, SkillPackPreview, SkillScope, UploadedSkill } from '@mp/api'
import { ChevronDown, ChevronRight, ClipboardCopy, FileUp, MoreHorizontal, Package, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, Field, Segmented, Tag, errorText } from '@/components/knowledge-ui.tsx'
import { ScopePicker, scopeProblem } from '@/components/new-skill-dialog.tsx'
import { selectClass } from '@/components/start-form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.tsx'
import { Input } from '@/components/ui/input.tsx'
import { useApi } from '@/lib/api.tsx'
import { Can } from '@/lib/auth.tsx'
import { agoPhrase, pluralize } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/** Uploaded packs of skills (docs/spec.md "Uploaded packs"): the dialog that reads a zip and installs it, and a pack's row. */

/** A pack with more skills than this starts as found by search. */
const LIST_ALL_MAX = 30

const NOTE_LABELS: Record<PackNote['kind'], string> = {
  missing_file: 'Names a file the pack doesn’t have',
  script: 'Runs a script (off here unless an admin allows it)',
  other_tool: 'Uses a tool employees don’t have',
  saves_files: 'Saves into the pack’s folder, which is read-only',
  sends_data: 'May send data somewhere',
  too_long: 'Too long to load at once',
}

/** What to revise, as a list to work through outside the app. */
export function reviseList(p: Pick<SkillPackPreview, 'name' | 'skills' | 'unused'>): string {
  const lines = [`# ${p.name}: what to revise`, '']
  if (p.unused.length) lines.push('Not used here (can be left out):', ...p.unused.map((u) => `- ${u}`), '')
  for (const k of p.skills) {
    if (!k.notes.length && !k.problem) continue
    lines.push(`## ${k.name}`, '')
    if (k.problem) lines.push(`- Can't be installed: ${k.problem}`)
    for (const n of k.notes) lines.push(`- ${NOTE_LABELS[n.kind]}: \`${n.what}\` (${n.file}:${n.line})`)
    lines.push('')
  }
  return lines.join('\n')
}

function UploadedSkillRow({ k, picked, onPick }: { k: UploadedSkill; picked: boolean; onPick(on: boolean): void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="border-b px-3 py-1.5 last:border-b-0" data-testid="uploaded-skill">
      <div className="flex min-w-0 items-center gap-2">
        <Checkbox
          checked={picked}
          disabled={!!k.problem}
          onCheckedChange={(v) => onPick(v === true)}
          aria-label={`Install ${k.name}`}
        />
        <span className={cn('shrink-0 text-mini font-medium', !picked && 'text-fg-tertiary')}>{k.name}</span>
        {k.change === 'new' && <Tag>new</Tag>}
        {k.change === 'changed' && <Tag>changed</Tag>}
        {k.editedHere && <Tag title="Installing replaces what was edited here">edited here</Tag>}
        <span className="min-w-0 flex-1 truncate text-micro text-fg-quaternary">{k.problem ?? k.description}</span>
        {k.notes.length > 0 && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="inline-flex shrink-0 items-center gap-0.5 text-micro text-fg-tertiary hover:text-foreground"
          >
            {k.notes.length} to revise {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          </button>
        )}
      </div>
      {open && (
        <ul className="mt-1 mb-1 flex flex-col gap-1 pl-6 text-micro text-fg-tertiary">
          {k.notes.map((n) => (
            <li key={`${n.kind}:${n.what}`}>
              {NOTE_LABELS[n.kind]}: <span className="font-mono break-all text-fg-secondary">{n.what}</span>{' '}
              <span className="text-fg-quaternary">line {n.line}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Reads a zip, shows its skills and what to revise, and installs the ones picked; with `pack`, as its new version. */
export function SkillPackDialog({
  open,
  onOpenChange,
  pack,
  onDone,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  pack?: SkillPackInfo
  onDone(): void
}) {
  const api = useApi()
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<SkillPackPreview | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [name, setName] = useState('')
  const [scope, setScope] = useState<SkillScope>({ type: 'company' })
  const [mode, setMode] = useState<'search' | 'all'>('search')
  const [entry, setEntry] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setFile(null)
    setPreview(null)
    setScope({ type: 'company' })
    setEntry('')
    setError(null)
  }, [open])

  const act = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const read = (f: File) =>
    act(async () => {
      const p = await api.previewSkillPack(f, pack ? { packId: pack.id } : {})
      setFile(f)
      setPreview(p)
      setName(p.name)
      setPicked(new Set(p.skills.filter((k) => !k.problem).map((k) => k.dir)))
      setMode(p.skills.length > LIST_ALL_MAX ? 'search' : 'all')
      setEntry('')
    })

  const chosen = preview?.skills.filter((k) => picked.has(k.dir)) ?? []
  const replaced = preview?.skills.filter((k) => k.editedHere) ?? []
  const revise = preview?.skills.filter((k) => k.notes.length || k.problem) ?? []
  const install = () =>
    act(async () => {
      if (!file || !preview) return
      const problem = pack ? null : scopeProblem(scope)
      if (problem) throw new Error(problem)
      const always = scope.type === 'channel' && !!entry
      await api.installSkillPack(file, {
        skills: chosen.map((k) => k.dir),
        ...(pack
          ? { packId: pack.id, ...(replaced.length ? { confirm: true } : {}) }
          : {
              name: name.trim() || preview.name,
              scope,
              listed: mode === 'all' ? ('all' as const) : entry ? [entry] : [],
              ...(always ? { alwaysApply: entry } : {}),
            }),
      })
      toast(pack ? `${pack.name} is updated` : `${name.trim() || preview.name} is installed`, {
        description: `${pluralize(chosen.length, 'skill')}, ready from employees' next piece of work.`,
      })
      onOpenChange(false)
      onDone()
    })

  let body: ReactNode
  if (!preview)
    body = (
      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        disabled={busy}
        className="flex h-32 flex-col items-center justify-center gap-2 rounded-lg border border-dashed text-mini text-fg-tertiary transition-quick hover:bg-secondary"
      >
        <FileUp className="size-4" />
        {busy ? 'Reading it…' : 'Choose a zip'}
      </button>
    )
  else
    body = (
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-mini text-fg-secondary">
          <span>
            {pluralize(preview.skills.length, 'skill')} in {pluralize(preview.files, 'file')}
          </span>
          {revise.length > 0 && <span className="text-fg-tertiary">{revise.length} with something to revise</span>}
          <span className="ml-auto flex gap-1">
            {(revise.length > 0 || preview.unused.length > 0) && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(reviseList(preview))
                  toast('Copied', { description: 'Every place to revise, by skill, with its file and line.' })
                }}
              >
                <ClipboardCopy /> Copy what to revise
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()} disabled={busy}>
              Another zip
            </Button>
          </span>
        </div>
        <div className="rounded-lg border">
          <label className="flex items-center gap-2 border-b px-3 py-1.5 text-micro text-fg-tertiary" htmlFor="pack-all">
            <Checkbox
              id="pack-all"
              checked={chosen.length > 0 && chosen.length === preview.skills.filter((k) => !k.problem).length}
              onCheckedChange={(v) =>
                setPicked(new Set(v === true ? preview.skills.filter((k) => !k.problem).map((k) => k.dir) : []))
              }
            />
            {chosen.length} picked
          </label>
          <div className="max-h-72 overflow-y-auto">
            {preview.skills.map((k) => (
              <UploadedSkillRow
                key={k.dir}
                k={k}
                picked={picked.has(k.dir)}
                onPick={(on) =>
                  setPicked((s) => {
                    const next = new Set(s)
                    if (on) next.add(k.dir)
                    else next.delete(k.dir)
                    return next
                  })
                }
              />
            ))}
          </div>
        </div>
        {preview.unused.length > 0 && (
          <p className="text-micro text-fg-tertiary">
            Not used here: <span className="font-mono">{preview.unused.join(', ')}</span>
          </p>
        )}
        {pack ? (
          <>
            {preview.gone.length > 0 && (
              <p className="text-mini text-fg-secondary">
                Removed, because the zip no longer has them: {preview.gone.join(', ')}.
              </p>
            )}
            {replaced.length > 0 && (
              <p className="text-mini text-[var(--red)]" data-testid="pack-replaces">
                Edited here, and replaced by this version: {replaced.map((k) => k.name).join(', ')}. The edited text stays under
                each skill’s versions.
              </p>
            )}
          </>
        ) : (
          <>
            <Field id="pack-name" label="Name">
              <Input id="pack-name" value={name} onChange={(e) => setName(e.target.value)} className="h-8 max-w-64" />
            </Field>
            <ScopePicker value={scope} onChange={setScope} id="pack-scope" />
            <Segmented<'search' | 'all'>
              label="How employees find them"
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: 'search',
                  label: 'By searching',
                  hint: 'Employees search for a fitting skill when work calls for one. Best for many skills.',
                },
                {
                  value: 'all',
                  label: 'All in their list',
                  hint: 'Every skill is in the list employees start each piece of work with.',
                },
              ]}
            />
            {(mode === 'search' || scope.type === 'channel') && (
              <Field
                id="pack-entry"
                label="Entry skill"
                hint={
                  scope.type === 'channel'
                    ? 'Given to every run in the channel; it can point to the others.'
                    : 'Stays in employees’ list; it can point to the others.'
                }
              >
                <select id="pack-entry" value={entry} onChange={(e) => setEntry(e.target.value)} className={selectClass}>
                  <option value="">None</option>
                  {chosen.map((k) => (
                    <option key={k.dir} value={k.dir}>
                      {k.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </>
        )}
      </div>
    )

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-h-[92svh] gap-4 overflow-y-auto sm:max-w-[720px]" data-testid="skill-pack-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">{pack ? `New version of ${pack.name}` : 'Upload a pack of skills'}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            A zip of skill folders (each with a SKILL.md) and the folders they share. You see what’s in it, and what won’t work
            here, before anything is installed. It stays on this server.
          </DialogDescription>
        </DialogHeader>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          aria-label="Pack zip"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void read(f)
            e.target.value = ''
          }}
        />
        {body}
        {error && (
          <p role="alert" className="text-mini text-[var(--red)]">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          {preview && (
            <Button size="sm" onClick={install} disabled={busy || !chosen.length} data-testid="install-pack">
              {busy
                ? 'Installing…'
                : pack
                  ? replaced.length
                    ? 'Replace and update'
                    : 'Update'
                  : `Install ${pluralize(chosen.length, 'skill')}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** An uploaded pack on the Skills page: its skills folded away, a new version, removing it. */
export function SkillPackRow({
  pack,
  items,
  open: forced,
  row,
  onChanged,
}: {
  pack: SkillPackInfo
  items: SkillListItem[]
  /** Unfolded (a search is on). */
  open: boolean
  row(i: SkillListItem): ReactNode
  onChanged(): void
}) {
  const api = useApi()
  const [open, setOpen] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [removing, setRemoving] = useState(false)
  const shown = open || forced
  return (
    <div data-testid="skill-pack">
      <div className="flex min-w-0 items-center gap-3 px-4 py-2 sm:px-6">
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          <Package className="size-3.5 shrink-0 text-fg-tertiary" />
          <span className="font-medium text-fg-secondary">{pack.name}</span>
          <span className="truncate text-micro text-fg-tertiary">
            {pluralize(pack.skills, 'skill')}
            {pack.unlisted > 0 &&
              (pack.unlisted === pack.skills ? ', found by searching' : `, ${pack.unlisted} found by searching`)}
            {pack.upload && ` · uploaded ${agoPhrase(pack.upload.uploadedAt)}`}
          </span>
          {shown ? (
            <ChevronDown className="size-3.5 text-fg-quaternary" />
          ) : (
            <ChevronRight className="size-3.5 text-fg-quaternary" />
          )}
        </button>
        <Can need="admin">
          <Button size="sm" variant="ghost" onClick={() => setUpdating(true)}>
            <FileUp /> <span className="hidden sm:inline">New version</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label={`More for ${pack.name}`}>
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setRemoving(true)} className="text-[var(--red)]">
                <Trash2 /> Remove the pack
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </Can>
      </div>
      {shown && items.map(row)}
      <SkillPackDialog open={updating} onOpenChange={setUpdating} pack={pack} onDone={onChanged} />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${pack.name}?`}
        description={`Its ${pluralize(pack.skills, 'skill')} go too, and employees stop seeing them.`}
        confirm="Remove"
        onConfirm={() =>
          void api
            .deleteSkillPack(pack.id)
            .then(onChanged)
            .catch((e) => toast(errorText(e)))
        }
      />
    </div>
  )
}
