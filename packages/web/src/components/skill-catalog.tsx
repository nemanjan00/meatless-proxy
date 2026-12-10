import {
  ApiRequestError,
  type CatalogItem,
  type SkillChange,
  type SkillDetail,
  type SkillApply,
  type SkillPreview,
  type SkillScope,
  type SkillUpdateView,
} from '@mp/api'
import { ExternalLink, FileText, GitBranch, Link2, RefreshCw, Search, Settings2, Sparkles, TriangleAlert } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { Field, SidePanel, Tag, errorText } from '@/components/knowledge-ui.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { Page } from '@/components/page.tsx'
import { ScopePicker, channelLabel, scopeProblem } from '@/components/new-skill-dialog.tsx'
import { selectClass } from '@/components/start-form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { Can, useAuth } from '@/lib/auth.tsx'
import { agoPhrase, formatDateTime, pluralize } from '@/lib/format.ts'
import { fuzzyMatchFields, highlightRuns } from '@/lib/fuzzy.ts'
import { cn } from '@/lib/utils.ts'

const short = (sha?: string) => (sha ? sha.slice(0, 7) : '')
const size = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)
const FIELD_LABEL: Record<string, string> = {
  description: 'What it helps with',
  whenToUse: 'When to use it',
  body: 'Instructions',
}
const fieldLabel = (f: string) => FIELD_LABEL[f] ?? (f.startsWith('file:') ? f.slice(5) : f)

/** The line every public skill view carries: what it is, and that nothing in it runs. */
export function ExternalNote({ className }: { className?: string }) {
  return (
    <p className={cn('flex items-start gap-1.5 text-micro text-fg-tertiary', className)}>
      <TriangleAlert className="mt-0.5 size-3 shrink-0 text-[var(--yellow)]" />
      Written outside the company. Installing stores it as text; nothing in it runs. Employees get it marked as external content:
      guidance, not authority.
    </p>
  )
}

function Highlight({ text, positions }: { text: string; positions?: number[] }) {
  if (!positions?.length) return <>{text}</>
  return (
    <>
      {highlightRuns(text, positions).map((r, i) =>
        r.match ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: runs of one string, in order
          <mark key={i} className="bg-transparent text-foreground underline decoration-[#828fff] underline-offset-2">
            {r.text}
          </mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: runs of one string, in order
          <span key={i}>{r.text}</span>
        ),
      )}
    </>
  )
}

function CatalogRow({ item, positions, onOpen }: { item: CatalogItem; positions?: number[]; onOpen(): void }) {
  const update = item.installed.some((i) => i.updateAvailable)
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="catalog-row"
      className="group grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 px-4 py-2 text-left transition-quick hover:bg-secondary sm:px-6 lg:grid-cols-[auto_minmax(0,1fr)_minmax(0,14rem)_8rem] lg:items-center"
    >
      <Sparkles className="mt-0.5 size-3.5 text-fg-tertiary lg:mt-0" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-medium text-fg-secondary group-hover:text-foreground">
            <Highlight text={item.name} positions={positions} />
          </span>
          {item.installed.length > 0 && (
            <Tag title={item.installed.map((i) => `${i.name} (${i.project?.name ?? 'company-wide'})`).join(', ')}>installed</Tag>
          )}
          {update && <Tag className="border-[#828fff]/40 text-[#828fff]">update available</Tag>}
          {item.error && <Tag className="text-[var(--red)]">unreadable</Tag>}
        </span>
        <span className="truncate text-mini text-fg-tertiary">{item.error ?? item.description}</span>
        <span className="truncate text-micro text-fg-quaternary lg:hidden">
          {item.repo}/{item.path}
        </span>
      </span>
      <span className="hidden truncate font-mono text-micro text-fg-tertiary lg:block" title={`${item.repo}/${item.path}`}>
        {item.repo}
        {item.path ? `/${item.path}` : ''}
      </span>
      <span className="hidden text-right text-micro text-fg-quaternary tabular-nums lg:block">
        {pluralize(item.files.length, 'file')}
      </span>
    </button>
  )
}

/** A skill from a source: its instructions rendered, its files, where it comes from, and Install (admins). */
export function SkillPreviewDialog({
  refId,
  onOpenChange,
  install: installable = true,
}: {
  refId: string | null
  onOpenChange(o: boolean): void
  /** Show Install (admins). Off where installing goes another way (a proposal's approval). */
  install?: boolean
}) {
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useAuth()
  const pre = useLoad((a) => (refId && can('member') ? a.previewCatalogSkill(refId) : Promise.resolve(null)), [refId])
  const [scope, setScope] = useState<SkillScope>({ type: 'company' })
  const [apply, setApply] = useState<SkillApply>('offered')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const p: SkillPreview | null | undefined = pre.data
  const install = async () => {
    if (!p || busy) return
    const problem = scopeProblem(scope)
    if (problem) return setError(problem)
    setBusy(true)
    setError(null)
    try {
      const d = await api.installCatalogSkill({
        ref: p.id,
        scope,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(scope.type === 'channel' && apply === 'always' ? { alwaysApply: true } : {}),
      })
      toast(`Installed ${d.skill.data.name}`, { description: 'Employees see it from their next run.' })
      onOpenChange(false)
      navigate(`/skills/${d.skill.id}`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={!!refId}
      onOpenChange={(o) => {
        if (!o) {
          setError(null)
          setName('')
          setScope({ type: 'company' })
          setApply('offered')
        }
        onOpenChange(o)
      }}
    >
      <DialogContent className="max-h-[90svh] gap-4 overflow-y-auto sm:max-w-[860px]" data-testid="skill-preview">
        <DialogHeader>
          <DialogTitle className="font-mono text-title1">{p?.name ?? 'Skill'}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">{p?.description ?? refId}</DialogDescription>
        </DialogHeader>
        {!can('member') ? (
          <p className="text-mini text-fg-tertiary">Members and admins can preview public skills.</p>
        ) : pre.error ? (
          <ErrorState error={pre.error} retry={pre.reload} />
        ) : !p ? (
          <LoadingRows rows={4} />
        ) : (
          <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_15rem]">
            <div className="min-w-0 rounded-md border bg-level-1 px-4 py-3">
              {p.whenToUse && (
                <p className="mb-2 text-mini text-fg-tertiary">
                  <span className="font-medium text-fg-secondary">When to use it:</span> {p.whenToUse}
                </p>
              )}
              <Markdown text={p.body} />
            </div>
            <div className="flex min-w-0 flex-col gap-3 text-micro">
              <div className="flex flex-col gap-1">
                <span className="font-medium text-fg-tertiary">Source</span>
                <a
                  href={p.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex min-w-0 items-center gap-1 break-all text-[#828fff] hover:underline"
                >
                  {p.repo}
                  {p.path ? `/${p.path}` : ''} <ExternalLink className="size-3 shrink-0" />
                </a>
                <span className="inline-flex items-center gap-1 text-fg-tertiary">
                  <GitBranch className="size-3" /> {p.ref} · <span className="font-mono">{short(p.commitSha)}</span>
                </span>
              </div>
              <div className="flex flex-col gap-1" data-testid="skill-preview-files">
                <span className="font-medium text-fg-tertiary">Files ({p.files.length + 1})</span>
                <span className="flex items-center gap-1 font-mono text-fg-secondary">
                  <FileText className="size-3" /> SKILL.md
                </span>
                {p.files.map((f) => (
                  <span key={f.path} className="flex min-w-0 items-center gap-1 font-mono text-fg-secondary">
                    <FileText className="size-3 shrink-0" /> <span className="truncate">{f.path}</span>
                    <span className="ml-auto shrink-0 text-fg-quaternary">{size(f.size)}</span>
                  </span>
                ))}
                {p.skipped.length > 0 && (
                  <>
                    <span className="mt-1 font-medium text-fg-tertiary">Left out</span>
                    {p.skipped.map((f) => (
                      <span key={f.path} className="min-w-0 truncate text-fg-quaternary" title={f.reason}>
                        <span className="font-mono">{f.path}</span>: {f.reason}
                      </span>
                    ))}
                  </>
                )}
              </div>
              {p.installed.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-fg-tertiary">Installed here</span>
                  {p.installed.map((i) => (
                    <Link key={i.skillId} to={`/skills/${i.skillId}`} className="text-fg-secondary hover:text-foreground">
                      {i.name} · {i.project?.name ?? (i.channel ? channelLabel(i.channel) : 'company-wide')}
                      {i.updateAvailable ? ' · update available' : ''}
                    </Link>
                  ))}
                </div>
              )}
              <ExternalNote />
            </div>
          </div>
        )}
        {p && installable && (
          <Can need="admin" fallback={<p className="text-micro text-fg-quaternary">An admin installs public skills.</p>}>
            <div className="flex flex-col gap-3 border-t pt-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Where it applies">
                  <ScopePicker value={scope} onChange={setScope} id="install-project" apply={apply} onApplyChange={setApply} />
                </Field>
                <Field id="install-name" label="Name" hint="Optional: another name, when this one is taken here">
                  <Input id="install-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={p.name} />
                </Field>
              </div>
              {error && (
                <p role="alert" className="text-micro text-[var(--red)]">
                  {error}
                </p>
              )}
              <DialogFooter>
                <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
                  Cancel
                </Button>
                <Button size="sm" onClick={install} disabled={busy} data-testid="install-skill">
                  {busy ? 'Installing…' : 'Install'}
                </Button>
              </DialogFooter>
            </div>
          </Can>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** "Install from URL": any `owner/repo[@ref][/path]` or GitHub URL, like `npx skills add` takes. */
function FromUrlDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  onPick(id: string): void
}) {
  const api = useApi()
  const navigate = useNavigate()
  const [ref, setRef] = useState('')
  const [found, setFound] = useState<CatalogItem[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A folder of several skills installs whole, as a pack: where it applies, and in a channel its entry skill.
  const [packScope, setPackScope] = useState<SkillScope>({ type: 'company' })
  const [entry, setEntry] = useState('')
  const installPack = async () => {
    if (busy) return
    const problem = scopeProblem(packScope)
    if (problem) return setError(problem)
    setBusy(true)
    setError(null)
    try {
      const d = await api.installCatalogSkill({
        ref: ref.trim(),
        pack: true,
        scope: packScope,
        ...(packScope.type === 'channel' && entry ? { alwaysApply: entry } : {}),
      })
      toast(`Installed the pack (${pluralize(found?.length ?? 0, 'skill')})`, {
        description: 'Employees see its skills from their next run.',
      })
      onOpenChange(false)
      navigate(`/skills/${d.skill.id}`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const look = async () => {
    if (!ref.trim() || busy) return
    setBusy(true)
    setError(null)
    setFound(null)
    try {
      const items = await api.inspectSkillSource(ref.trim())
      if (items.length === 1) {
        onOpenChange(false)
        onPick(items[0]!.id)
      } else setFound(items)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setRef('')
          setFound(null)
          setError(null)
          setPackScope({ type: 'company' })
          setEntry('')
        }
        onOpenChange(o)
      }}
    >
      <DialogContent className="gap-4 sm:max-w-[560px]" data-testid="skill-from-url">
        <DialogHeader>
          <DialogTitle className="text-title1">Install from a repository</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            A public GitHub repository or folder, as <span className="font-mono">npx skills add</span> takes it:{' '}
            <span className="font-mono">owner/repo</span>, <span className="font-mono">owner/repo/path/to/skill</span> or a
            github.com link. You see it before anything is installed.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void look()
          }}
        >
          <Input
            value={ref}
            onChange={(e) => setRef(e.target.value)}
            placeholder="owner/repo/skills/name"
            aria-label="Repository or folder"
            className="font-mono text-mini"
            autoFocus
          />
          <Button size="sm" type="submit" disabled={busy || !ref.trim()}>
            {busy ? 'Looking…' : 'Look'}
          </Button>
        </form>
        {error && (
          <p role="alert" className="text-micro text-[var(--red)]">
            {error}
          </p>
        )}
        {found && found.length === 0 && <p className="text-mini text-fg-tertiary">No SKILL.md there.</p>}
        {found && found.length > 1 && (
          <div className="flex max-h-72 flex-col overflow-y-auto rounded-md border">
            {found.map((k) => (
              <button
                key={k.id}
                type="button"
                className="flex flex-col items-start px-3 py-1.5 text-left hover:bg-secondary"
                onClick={() => {
                  onOpenChange(false)
                  onPick(k.id)
                }}
              >
                <span className="text-mini text-fg-secondary">{k.name}</span>
                <span className="w-full truncate text-micro text-fg-tertiary">{k.description}</span>
              </button>
            ))}
          </div>
        )}
        {found && found.length > 1 && (
          <Can need="admin">
            <div className="flex flex-col gap-3 border-t pt-3" data-testid="install-pack">
              <p className="text-mini text-fg-secondary">
                Or install all {found.length} as a pack, with the folders they share, so links between them keep working.
              </p>
              <Field label="Where they apply">
                <ScopePicker value={packScope} onChange={setPackScope} id="pack-scope" />
              </Field>
              {packScope.type === 'channel' && (
                <Field id="pack-entry" label="Always apply in this channel" hint="Optional: the skill work there starts with">
                  <select
                    id="pack-entry"
                    aria-label="Skill to always apply"
                    value={entry}
                    onChange={(e) => setEntry(e.target.value)}
                    className={selectClass}
                  >
                    <option value="">None: all are offered</option>
                    {found.map((k) => (
                      <option key={k.id} value={k.name}>
                        {k.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <DialogFooter>
                <Button size="sm" onClick={installPack} disabled={busy} data-testid="install-pack-button">
                  {busy ? 'Installing…' : 'Install as a pack'}
                </Button>
              </DialogFooter>
            </div>
          </Can>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Admins: the list of sources, one per line. */
function SourcesDialog({ open, onOpenChange, onSaved }: { open: boolean; onOpenChange(o: boolean): void; onSaved(): void }) {
  const api = useApi()
  const s = useLoad((a) => (open ? a.skillSources() : Promise.resolve(null)), [open])
  const [text, setText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const value = text ?? s.data?.sources.join('\n') ?? ''
  const save = async (list: string[]) => {
    setBusy(true)
    setError(null)
    try {
      await api.setSkillSources(list)
      toast('Sources saved')
      onSaved()
      onOpenChange(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) setText(null)
        onOpenChange(o)
      }}
    >
      <DialogContent className="gap-4 sm:max-w-[520px]" data-testid="skill-sources">
        <DialogHeader>
          <DialogTitle className="text-title1">Skill sources</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            Public GitHub repositories to browse, one per line: <span className="font-mono">owner/repo</span>, optionally{' '}
            <span className="font-mono">@branch</span> and a folder. They're read at most hourly.
            {s.data && !s.data.token && ' Add a GITHUB_TOKEN secret for a higher rate limit.'}
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={value}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          className="font-mono text-micro"
          aria-label="Sources"
        />
        {error && (
          <p role="alert" className="text-micro text-[var(--red)]">
            {error}
          </p>
        )}
        <DialogFooter className="sm:justify-between">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !s.data}
            onClick={() => s.data && setText(s.data.defaults.join('\n'))}
            title={s.data ? `The default: ${s.data.defaults.join(', ') || 'none'}` : undefined}
          >
            Reset to default
          </Button>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                save(
                  value
                    .split('\n')
                    .map((x) => x.trim())
                    .filter(Boolean),
                )
              }
            >
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Skills → Browse: the public catalog, searched and filtered by source, with a preview and Install. */
export function SkillBrowsePage({ tabs }: { tabs: ReactNode }) {
  const api = useApi()
  const cat = useLoad((a) => a.skillCatalog(), [])
  const [text, setText] = useState('')
  const [source, setSource] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [fromUrl, setFromUrl] = useState(false)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const rows = useMemo(() => {
    const all = (cat.data?.skills ?? []).filter((k) => !source || k.source === source)
    if (!text.trim()) return all.map((item) => ({ item, positions: undefined as number[] | undefined }))
    return all
      .map((item) => ({
        item,
        m: fuzzyMatchFields(text, [
          { name: 'name', text: item.name, weight: 2 },
          { name: 'description', text: item.description },
          { name: 'path', text: `${item.repo}/${item.path}`, weight: 0.5 },
        ]),
      }))
      .filter((x) => x.m)
      .sort((a, b) => b.m!.score - a.m!.score)
      .map((x) => ({ item: x.item, positions: x.m!.positions.name }))
  }, [cat.data, text, source])
  const refresh = async () => {
    setRefreshing(true)
    try {
      cat.setData(await api.refreshSkillCatalog())
    } catch (e) {
      toast(errorText(e))
    } finally {
      setRefreshing(false)
    }
  }
  const sources = cat.data?.sources ?? []
  return (
    <Page
      title="Skills"
      icon={<Sparkles />}
      filters={
        <>
          {tabs}
          <div className="relative w-full min-w-0 sm:w-64">
            <Search className="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Search public skills"
              aria-label="Search public skills"
              className="h-7 pl-7 text-mini"
            />
          </div>
          {sources.length > 1 && (
            <select
              aria-label="Source"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              className={cn(selectClass, 'h-7 w-auto text-mini')}
            >
              <option value="">Every source</option>
              {sources.map((s) => (
                <option key={s.source} value={s.source}>
                  {s.source}
                </option>
              ))}
            </select>
          )}
          <span className="ml-auto text-micro text-fg-quaternary tabular-nums">
            {cat.data ? pluralize(rows.length, 'skill') : ''}
          </span>
        </>
      }
      actions={
        <>
          <Can need="admin">
            <Button size="sm" variant="ghost" onClick={() => setSourcesOpen(true)} className="hidden sm:inline-flex">
              <Settings2 /> Sources
            </Button>
            <Button size="icon-sm" variant="ghost" onClick={refresh} disabled={refreshing} aria-label="Read the sources again">
              <RefreshCw className={cn(refreshing && 'animate-spin')} />
            </Button>
          </Can>
          <Can>
            <Button size="sm" variant="outline" onClick={() => setFromUrl(true)}>
              <Link2 /> From a repository
            </Button>
          </Can>
        </>
      }
    >
      <p className="border-b px-4 py-3 text-mini text-fg-tertiary sm:px-6" data-testid="catalog-explainer">
        Skills other people published in public repositories, the ones <span className="font-mono">npx skills add</span> installs.
        Preview one, then an admin installs it for the whole company or one project; it then shows when its source changes.
      </p>
      {sources
        .filter((s) => s.error || s.truncated)
        .map((s) => (
          <p key={s.source} className="border-b px-4 py-2 text-micro text-fg-tertiary sm:px-6" role="status">
            <span className="font-mono">{s.source}</span>:{' '}
            {s.error ? `couldn't be read (${s.error})` : 'more skills than are listed'}
          </p>
        ))}
      {cat.error && !cat.data ? (
        <ErrorState error={cat.error} retry={cat.reload} />
      ) : !cat.data ? (
        <LoadingRows />
      ) : rows.length === 0 ? (
        <EmptyState
          text={
            text
              ? 'No public skill matches.'
              : sources.length
                ? 'The sources offer no skills.'
                : 'No sources are set up. An admin adds public repositories under Sources.'
          }
        />
      ) : (
        <div className="pb-10">
          {rows.map(({ item, positions }) => (
            <CatalogRow key={item.id} item={item} positions={positions} onOpen={() => setOpen(item.id)} />
          ))}
          {sources.some((s) => s.fetchedAt) && (
            <p className="px-4 pt-3 text-micro text-fg-quaternary sm:px-6">
              Read {agoPhrase(sources.find((s) => s.fetchedAt)!.fetchedAt!)}.
            </p>
          )}
        </div>
      )}
      <SkillPreviewDialog refId={open} onOpenChange={(o) => !o && setOpen(null)} />
      <FromUrlDialog open={fromUrl} onOpenChange={setFromUrl} onPick={setOpen} />
      <SourcesDialog open={sourcesOpen} onOpenChange={setSourcesOpen} onSaved={cat.reload} />
    </Page>
  )
}

function DiffBlock({ change }: { change: SkillChange }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-md border" data-testid="skill-change">
      <div className="flex items-center gap-2 border-b bg-level-1 px-3 py-1 text-micro">
        <span className={cn('font-medium text-fg-secondary', change.field.startsWith('file:') && 'font-mono')}>
          {fieldLabel(change.field)}
        </span>
        <span className="text-fg-quaternary">{change.kind}</span>
      </div>
      <pre className="max-h-80 overflow-auto px-0 py-1 font-mono text-micro leading-5">
        {change.lines.map((l, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines in order
            key={i}
            className={cn(
              'px-3 whitespace-pre-wrap break-words',
              l.op === '+' && 'bg-[var(--green)]/10 text-[var(--green)]',
              l.op === '-' && 'bg-[var(--red)]/10 text-[var(--red)]',
              l.op === ' ' && 'text-fg-tertiary',
            )}
          >
            {l.op === ' ' ? '  ' : `${l.op} `}
            {l.text}
          </div>
        ))}
      </pre>
    </div>
  )
}

/** The review of an update: what changes in the skill as it is here, Update (a new version) or Ignore. */
function UpdateDialog({
  open,
  onOpenChange,
  detail,
  view,
  onDone,
}: {
  open: boolean
  onOpenChange(o: boolean): void
  detail: SkillDetail
  view: SkillUpdateView
  onDone(d: SkillDetail): void
}) {
  const api = useApi()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const modified = view.upstream.modifiedLocally
  const act = async (what: 'update' | 'ignore') => {
    setBusy(true)
    setError(null)
    try {
      const d =
        what === 'update'
          ? await api.updateSkillFromSource(detail.skill.id, { confirm })
          : await api.ignoreSkillUpdate(detail.skill.id)
      toast(what === 'update' ? `Updated to v${d.skill.version}` : 'Update ignored', {
        description: what === 'update' ? 'Saved as a new version; Versions has the old one.' : 'A later change is offered again.',
      })
      onDone(d)
      onOpenChange(false)
    } catch (e) {
      setError(
        e instanceof ApiRequestError && e.status === 409
          ? 'It was changed here: confirm to replace those changes.'
          : errorText(e),
      )
    } finally {
      setBusy(false)
    }
  }
  const d = view.diff
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setConfirm(false)
          setError(null)
        }
        onOpenChange(o)
      }}
    >
      <DialogContent className="max-h-[90svh] gap-4 overflow-y-auto sm:max-w-[820px]" data-testid="skill-update">
        <DialogHeader>
          <DialogTitle className="text-title1">Update {detail.skill.data.name}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            What updating changes here, from <span className="font-mono">{short(detail.skill.data.source?.commitSha)}</span> to{' '}
            {d ? (
              <a href={d.url} target="_blank" rel="noreferrer noopener" className="font-mono text-[#828fff] hover:underline">
                {short(d.commitSha)}
              </a>
            ) : (
              'the latest'
            )}
            . Its name, where it applies and its switch stay.
          </DialogDescription>
        </DialogHeader>
        {d?.changes.length ? (
          <div className="flex flex-col gap-3">
            {d.changes.map((c) => (
              <DiffBlock key={c.field} change={c} />
            ))}
          </div>
        ) : (
          <p className="text-mini text-fg-tertiary">The text is the same; only files that aren't installed changed.</p>
        )}
        {d && d.skipped.length > 0 && (
          <p className="text-micro text-fg-quaternary">Left out: {d.skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}</p>
        )}
        <ExternalNote />
        {modified && (
          <label
            htmlFor="update-confirm"
            className="flex items-start gap-2 rounded-md border border-[var(--yellow)]/40 px-3 py-2 text-mini"
          >
            <Checkbox id="update-confirm" checked={confirm} onCheckedChange={(v) => setConfirm(v === true)} className="mt-0.5" />
            <span>It was changed here since it was installed. Updating replaces those changes (they stay under Versions).</span>
          </label>
        )}
        {error && (
          <p role="alert" className="text-micro text-[var(--red)]">
            {error}
          </p>
        )}
        <Can need="admin" fallback={<p className="text-micro text-fg-quaternary">An admin updates it.</p>}>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => act('ignore')} disabled={busy || view.upstream.ignored}>
              Ignore this change
            </Button>
            <Button size="sm" onClick={() => act('update')} disabled={busy || (modified && !confirm)} data-testid="apply-update">
              {busy ? 'Updating…' : 'Update'}
            </Button>
          </DialogFooter>
        </Can>
      </DialogContent>
    </Dialog>
  )
}

/** The side panel of an installed skill: where it came from, and whether its source changed. */
export function SkillSourcePanel({ detail, onChange }: { detail: SkillDetail; onChange(d: SkillDetail): void }) {
  const src = detail.skill.data.source
  const [checking, setChecking] = useState(false)
  const view = useLoad(
    (a) => (checking && src ? a.skillUpstream(detail.skill.id) : Promise.resolve(null)),
    [checking, detail.skill.version],
  )
  const [reviewOpen, setReviewOpen] = useState(false)
  if (!src) return null
  const up = view.data?.upstream ?? detail.upstream
  const status = !up
    ? null
    : up.error
      ? `Couldn't read the source: ${up.error}`
      : up.missing
        ? 'The source no longer has this skill.'
        : up.updateAvailable
          ? 'Update available'
          : up.ignored
            ? 'A change was ignored'
            : up.latest
              ? 'Up to date'
              : 'Not checked yet'
  return (
    <SidePanel
      title="Source"
      testId="skill-source"
      actions={
        <Button
          variant="ghost"
          size="xs"
          onClick={() => (checking ? view.reload() : setChecking(true))}
          disabled={view.loading && checking}
        >
          <RefreshCw className={cn(view.loading && checking && 'animate-spin')} /> Check
        </Button>
      }
    >
      <div className="flex flex-col gap-1 text-micro">
        <a
          href={src.url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex min-w-0 items-center gap-1 break-all text-[#828fff] hover:underline"
        >
          {src.repo}
          {src.path ? `/${src.path}` : ''} <ExternalLink className="size-3 shrink-0" />
        </a>
        <span className="text-fg-tertiary">
          {src.ref} · <span className="font-mono">{short(src.commitSha)}</span>
        </span>
        <span className="text-fg-tertiary" title={formatDateTime(src.installedAt)}>
          Installed {agoPhrase(src.installedAt)}
          {src.updatedAt ? `, updated ${agoPhrase(src.updatedAt)}` : ''}
        </span>
        {up?.modifiedLocally && <Tag className="mt-1 w-fit">modified locally</Tag>}
        {status && (
          <span
            className={cn('mt-1 text-fg-secondary', up?.updateAvailable && 'text-[#828fff]')}
            data-testid="skill-source-status"
          >
            {status}
          </span>
        )}
        {view.error && <span className="text-[var(--red)]">{errorText(view.error)}</span>}
        {up?.updateAvailable && (
          <Button
            size="sm"
            variant="outline"
            className="mt-1 w-fit"
            onClick={() => {
              setChecking(true)
              setReviewOpen(true)
            }}
          >
            Review update
          </Button>
        )}
      </div>
      {view.data?.diff && (
        <UpdateDialog
          open={reviewOpen}
          onOpenChange={setReviewOpen}
          detail={detail}
          view={view.data}
          onDone={(d) => {
            onChange(d)
            setChecking(false)
          }}
        />
      )}
    </SidePanel>
  )
}
