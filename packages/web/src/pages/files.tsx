import { ApiRequestError, type FileEntry } from '@mp/api'
import { ChevronRight, FileText, Link2, Lock, Share2, Timer, Upload } from 'lucide-react'
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { copyText } from '@/components/copy.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { FileTypeIcon, FolderIcon } from '@/components/file-icon.tsx'
import { useFileUploads } from '@/components/file-upload.tsx'
import { FileViewer } from '@/components/file-viewer.tsx'
import { Page } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { formatBytes } from '@/lib/environments.ts'
import { absoluteHref, ancestors, breadcrumbs, filesHref, parseFilesSplat } from '@/lib/files.ts'
import { agoPhrase, expiresPhrase, formatDateTime } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

type Permission = 'read' | 'write'

/** Names that may be images: the list shows a thumbnail, which the server serves only if the bytes are one. */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i
/** Bigger images get an icon in the list, not a thumbnail (the original is loaded: there are no server-made thumbnails). */
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024

const versionOpt = (version: number | undefined) => (version !== undefined ? { version } : {})
const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
const within = (dir: string, path: string) => dir === '/' || path === dir || path.startsWith(`${dir}/`)

/** A file row's icon: a lazy thumbnail for a small image, else its type's icon. */
function EntryIcon({ employeeId, file, open }: { employeeId: string; file: FileEntry; open?: boolean }) {
  const api = useApi()
  const [broken, setBroken] = useState(false)
  if (file.type === 'dir') return <FolderIcon open={open} shared={!!file.shared && file.path.split('/').length <= 3} />
  if (IMAGE_NAME.test(file.name)) {
    const src = file.size <= THUMBNAIL_MAX_BYTES && !broken ? api.fileUrl(employeeId, file.path, versionOpt(file.version)) : ''
    return src ? (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        width={16}
        height={16}
        onError={() => setBroken(true)}
        className="size-4 shrink-0 rounded-sm border object-cover"
        data-testid="file-thumbnail"
      />
    ) : (
      <span data-testid="file-image-icon" className="contents">
        <FileTypeIcon name={file.name} />
      </span>
    )
  }
  return <FileTypeIcon name={file.name} />
}

/** The tree in the sidebar: a directory's entries, folders opening in place. Every row links to its page. */
function Dir({
  employeeId,
  dir,
  depth,
  selected,
  expanded,
  refresh,
  onToggle,
  onEntries,
}: {
  employeeId: string
  dir: string
  depth: number
  /** The file or directory open on the right. */
  selected: string
  expanded: Set<string>
  /** Changes to reload the listing (after an upload). */
  refresh: number
  /** A folder row was clicked. */
  onToggle(dir: FileEntry, parent: string): void
  /** The entries of a listing, for what was shared with you (your permission there). */
  onEntries(entries: FileEntry[]): void
}) {
  const list = useLoad((a) => a.listFiles(employeeId, dir), [employeeId, dir, refresh])
  useEffect(() => {
    if (list.data) onEntries(list.data)
  }, [list.data, onEntries])
  if (list.error && depth === 0) return <p className="px-2 py-1 text-micro text-fg-tertiary">{accessMessage(list.error, true)}</p>
  if (!list.data) return depth === 0 ? <LoadingRows rows={4} /> : null
  return (
    // biome-ignore lint/a11y/useSemanticElements: a tree's nested level is an ARIA group, not a fieldset
    <div role="group">
      {list.data.map((f: FileEntry) => {
        const open = f.type === 'dir' && expanded.has(f.path)
        const isSelected = selected === f.path
        return (
          <div key={f.path} role="none">
            <Link
              to={filesHref(employeeId, f.path, f.type === 'dir')}
              role="treeitem"
              aria-expanded={f.type === 'dir' ? open : undefined}
              aria-selected={isSelected}
              aria-current={isSelected ? 'page' : undefined}
              onClick={(e) => {
                if (f.type !== 'dir' || e.metaKey || e.ctrlKey || e.shiftKey) return
                // Opening a folder follows the link to it; closing one stays (or goes up, from inside it).
                if (open) e.preventDefault()
                onToggle(f, dir)
              }}
              ref={isSelected ? (el) => el?.scrollIntoView?.({ block: 'nearest' }) : undefined}
              data-dir={f.type === 'dir' ? f.path : dir}
              data-permission={f.shared?.permission ?? ''}
              data-testid="file-row"
              className={cn(
                'flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                isSelected && 'bg-secondary text-foreground',
              )}
              style={{ paddingLeft: 6 + depth * 14 }}
            >
              {f.type === 'dir' ? (
                <ChevronRight className={cn('size-3 shrink-0 text-fg-quaternary transition-quick', open && 'rotate-90')} />
              ) : (
                <span className="w-3 shrink-0" />
              )}
              <EntryIcon employeeId={employeeId} file={f} open={open} />
              <span className={cn('min-w-0 truncate text-fg-secondary', isSelected && 'text-foreground')}>{f.name}</span>
              {(f.shared || f.expiresAt) && (
                <span className="ml-auto flex shrink-0 items-center gap-1.5 text-tiny text-fg-quaternary">
                  {f.expiresAt && (
                    <span className="flex items-center gap-0.5" title={formatDateTime(f.expiresAt)} data-testid="file-expiry">
                      <Timer className="size-3" aria-hidden />
                      {expiresPhrase(f.expiresAt).replace(/^expires /, '')}
                    </span>
                  )}
                  {f.shared && <Share2 className="size-3" aria-label={`shared, ${f.shared.permission}`} />}
                </span>
              )}
            </Link>
            {open && (
              <Dir
                employeeId={employeeId}
                dir={f.path}
                depth={depth + 1}
                selected={selected}
                expanded={expanded}
                refresh={refresh}
                onToggle={onToggle}
                onEntries={onEntries}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Why a file or folder can't be shown, in words. */
function accessMessage(e: Error, dir = false): string {
  const what = dir ? 'folder' : 'file'
  if (e instanceof ApiRequestError && e.status === 403)
    return `You don’t have access to this ${what}. An employee’s files are private to admins and the people it shares them with.`
  if (e instanceof ApiRequestError && e.status === 404) return `There’s no such ${what}: it may have been moved, or deleted.`
  return `Couldn’t load this ${what}: ${e.message}`
}

/** The path above the content: the employee, each folder, the file; with Copy link. */
function Crumbs({ employeeId, name, path, dir }: { employeeId: string; name: string; path: string; dir: boolean }) {
  const parts = breadcrumbs(path)
  const href = filesHref(employeeId, path, dir)
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4 md:px-6" data-testid="file-breadcrumbs">
      <nav aria-label="Breadcrumbs" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-mini">
        <Link
          to={filesHref(employeeId, '/', true)}
          className={cn(
            'flex shrink-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-fg-tertiary hover:bg-secondary hover:text-foreground',
            !parts.length && 'text-foreground',
          )}
          {...(!parts.length ? { 'aria-current': 'page' as const } : {})}
        >
          <EmployeeAvatar name={name} className="size-4" />
          {name}
        </Link>
        {parts.map((c, i) => {
          const last = i === parts.length - 1
          return (
            <span key={c.path} className={cn('flex min-w-0 items-center gap-1', !last && 'max-md:hidden')}>
              <ChevronRight className="size-3 shrink-0 text-fg-quaternary" aria-hidden />
              {last ? (
                <span aria-current="page" className="truncate px-1 font-medium text-foreground">
                  {c.name}
                </span>
              ) : (
                <Link
                  to={filesHref(employeeId, c.path, true)}
                  className="truncate rounded-md px-1 py-0.5 text-fg-tertiary hover:bg-secondary hover:text-foreground"
                >
                  {c.name}
                </Link>
              )}
            </span>
          )
        })}
      </nav>
      <Button
        variant="ghost"
        size="xs"
        className="shrink-0 text-fg-tertiary hover:text-foreground"
        data-testid="copy-link"
        onClick={async () => {
          if (await copyText(absoluteHref(href)))
            toast('Link copied', { description: 'Opens for admins and people it’s shared with.' })
          else toast('Couldn’t copy: copy the address from the address bar')
        }}
      >
        <Link2 />
        Copy link
      </Button>
    </div>
  )
}

/** A folder on the right: its entries as a table, each a link. */
function DirectoryView({ employeeId, path, refresh }: { employeeId: string; path: string; refresh: number }) {
  const list = useLoad((a) => a.listFiles(employeeId, path), [employeeId, path, refresh])
  if (list.error)
    return list.error instanceof ApiRequestError && list.error.status === 403 ? (
      <NoAccess text={accessMessage(list.error, true)} />
    ) : (
      <ErrorState error={new Error(accessMessage(list.error, true))} retry={list.reload} />
    )
  if (!list.data) return <LoadingRows rows={5} />
  if (!list.data.length)
    return <EmptyState text={path === '/' ? 'Nothing here yet, or nothing shared with you.' : 'This folder is empty.'} />
  return (
    <div className="overflow-hidden rounded-xl border" data-testid="directory-view">
      <table className="w-full text-mini">
        <thead className="bg-level-1 text-left text-micro text-fg-tertiary">
          <tr className="h-8">
            <th className="px-3 font-normal">Name</th>
            <th className="hidden w-24 px-3 text-right font-normal sm:table-cell">Size</th>
            <th className="hidden w-40 px-3 font-normal md:table-cell">Modified</th>
          </tr>
        </thead>
        <tbody>
          {list.data.map((f) => (
            <tr key={f.path} className="h-9 border-t hover:bg-secondary/60">
              <td className="max-w-0 px-3">
                <Link
                  to={filesHref(employeeId, f.path, f.type === 'dir')}
                  className="flex min-w-0 items-center gap-2 text-fg-secondary hover:text-foreground"
                >
                  <EntryIcon employeeId={employeeId} file={f} />
                  <span className="truncate">{f.name}</span>
                  {f.expiresAt && (
                    <span className="shrink-0 text-micro text-fg-quaternary" title={formatDateTime(f.expiresAt)}>
                      {expiresPhrase(f.expiresAt)}
                    </span>
                  )}
                  {f.shared && (
                    <Share2 className="size-3 shrink-0 text-fg-quaternary" aria-label={`shared, ${f.shared.permission}`} />
                  )}
                </Link>
              </td>
              <td className="hidden px-3 text-right text-fg-tertiary tabular-nums sm:table-cell">
                {f.type === 'dir' ? '—' : formatBytes(f.size)}
              </td>
              <td
                className="hidden px-3 text-fg-tertiary md:table-cell"
                title={f.updatedAt ? formatDateTime(f.updatedAt) : undefined}
              >
                {f.updatedAt ? agoPhrase(f.updatedAt) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function NoAccess({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center" data-testid="no-access">
      <Lock className="size-6 text-fg-quaternary" aria-hidden />
      <p className="max-w-md text-fg-tertiary">{text}</p>
    </div>
  )
}

/** A file on the right. A path that turns out to be a folder (an older link without the trailing slash) opens as one. */
function FileView({
  employeeId,
  path,
  permission,
  canWrite,
}: {
  employeeId: string
  path: string
  permission?: Permission
  canWrite: boolean
}) {
  const navigate = useNavigate()
  const file = useLoad(
    async (a) => {
      try {
        return await a.readFile(employeeId, path)
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 403) throw e
        const entries = await a.listFiles(employeeId, path).catch(() => [])
        if (entries.length) return null
        throw e
      }
    },
    [employeeId, path],
  )
  useEffect(() => {
    if (file.data === null) navigate(filesHref(employeeId, path, true), { replace: true })
  }, [file.data, employeeId, path, navigate])
  if (file.error)
    return file.error instanceof ApiRequestError && file.error.status === 403 ? (
      <NoAccess text={accessMessage(file.error)} />
    ) : (
      <ErrorState error={new Error(accessMessage(file.error))} retry={file.reload} />
    )
  if (!file.data) return <LoadingRows rows={6} />
  const readOnly = !canWrite
  return (
    <FileViewer
      key={`${file.data.path}@${file.data.version}`}
      employeeId={employeeId}
      file={file.data}
      readOnly={readOnly}
      onSaved={file.setData}
      badges={
        <>
          {readOnly && (path.startsWith('/shared/') || permission === 'read') && (
            <span className="ml-1 rounded-sm border px-1 text-tiny">shared · read-only</span>
          )}
          {permission === 'write' && <span className="ml-1 rounded-sm border px-1 text-tiny">shared with you</span>}
        </>
      }
    />
  )
}

/** One employee's files: the tree on the left, the open folder or file on the right, all at its URL. */
function EmployeeFiles({ employeeId, path, dir }: { employeeId: string; path: string; dir: boolean }) {
  const { employees } = useEmployees()
  const navigate = useNavigate()
  const { can } = useAuth()
  const emp = employees.find((e) => e.id === employeeId)
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([...ancestors(path), ...(dir ? [path] : []), ...(path === '/' ? ['/notes'] : [])]),
  )
  // A link or back/forward to somewhere deeper opens the folders on the way.
  useEffect(() => {
    setExpanded((s) => {
      const want = [...ancestors(path), ...(dir ? [path] : [])].filter((p) => !s.has(p))
      return want.length ? new Set([...s, ...want]) : s
    })
  }, [path, dir])
  const [perms, setPerms] = useState<Map<string, Permission>>(new Map())
  const onEntries = useCallback((entries: FileEntry[]) => {
    setPerms((m) => {
      const changed = entries.filter((e) => e.shared && m.get(e.path) !== e.shared.permission)
      if (!changed.length) return m
      const n = new Map(m)
      for (const e of changed) n.set(e.path, e.shared!.permission)
      return n
    })
  }, [])
  /** Your permission at a path: what was shared there, or on a folder above it. */
  const permOf = useCallback(
    (p: string): Permission | undefined => {
      for (let q = p; ; q = dirOf(q)) {
        const v = perms.get(q)
        if (v) return v
        if (q === '/') return undefined
      }
    },
    [perms],
  )
  // Admins write anywhere but /shared (other employees' files); members where a write share covers it.
  const canWrite = useCallback(
    (p: string) => (can('admin') ? !within('/shared', p) : can('member') && permOf(p) === 'write'),
    [can, permOf],
  )
  const cwd = dir ? path : dirOf(path)
  const [refresh, setRefresh] = useState(0)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const onUploaded = useCallback(() => setRefresh((n) => n + 1), [])
  const uploads = useFileUploads(employeeId, onUploaded)
  const writable = useMemo(() => canWrite(cwd), [canWrite, cwd])

  const onToggle = useCallback(
    (f: FileEntry, parent: string) => {
      setExpanded((s) => {
        const n = new Set(s)
        if (n.has(f.path)) n.delete(f.path)
        else n.add(f.path)
        return n
      })
      // Closing the folder you're in goes up to the one it's in; opening one goes there (the link does).
      if (expanded.has(f.path) && within(f.path, path)) navigate(filesHref(employeeId, parent, true))
    },
    [expanded, path, employeeId, navigate],
  )

  /** Where a drag is over: the folder row under the pointer (a file row: its folder), else the current directory. */
  const targetOf = (e: DragEvent): string => {
    const row = (e.target as HTMLElement).closest?.('[data-dir]') as HTMLElement | null
    return row?.dataset.dir ?? cwd
  }
  const isFileDrag = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files')
  const dragOver = (e: DragEvent) => {
    if (!isFileDrag(e)) return
    const t = targetOf(e)
    if (!canWrite(t)) {
      setDropTarget(null)
      return
    }
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    setDropTarget(t)
  }
  const drop = (e: DragEvent) => {
    setDropTarget(null)
    const files = e.dataTransfer?.files
    if (!files?.length) return
    const t = targetOf(e)
    if (!canWrite(t)) return
    e.preventDefault()
    void uploads.upload([...files], t)
  }
  const permission = permOf(path)

  const note = `Private to ${emp?.data.name ?? 'this employee'}'s sessions and admins. You see what it shared with you; files others shared with it appear under /shared (admins only).`
  return (
    <>
      <nav
        className={cn(
          'flex shrink-0 flex-col gap-2 overflow-auto border-b bg-level-1 p-2 transition-quick max-md:max-h-64 md:w-64 md:border-r md:border-b-0',
          dropTarget && 'bg-accent-tint ring-2 ring-ring ring-inset',
        )}
        aria-label="Files"
        data-testid="file-list"
        onDragOver={dragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null)
        }}
        onDrop={drop}
      >
        <div className="flex flex-wrap gap-1">
          {employees.map((e) => (
            <Link
              key={e.id}
              to={filesHref(e.id, '/', true)}
              aria-current={e.id === employeeId ? 'page' : undefined}
              className={cn(
                'flex h-6 items-center gap-1 rounded-md border border-transparent px-1.5 text-micro text-fg-tertiary hover:text-foreground',
                e.id === employeeId && 'border-border bg-secondary text-foreground',
              )}
            >
              <EmployeeAvatar name={e.data.name} className="size-3.5" />
              {e.data.name}
            </Link>
          ))}
        </div>
        <div className="flex items-center gap-1.5 px-1">
          <span className="min-w-0 flex-1 truncate text-micro text-fg-tertiary" data-testid="upload-target">
            {dropTarget ? 'Drop to upload to ' : 'In '}
            <span className="font-mono text-fg-secondary">{dropTarget ?? cwd}</span>
          </span>
          {writable && (
            <>
              <Button
                variant="secondary"
                size="xs"
                disabled={uploads.busy}
                onClick={() => picker.current?.click()}
                title={`Upload files to ${cwd} (or drop them here)`}
              >
                <Upload />
                Upload
              </Button>
              <input
                ref={picker}
                type="file"
                multiple
                className="hidden"
                data-testid="upload-input"
                aria-label={`Upload files to ${cwd}`}
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])]
                  e.target.value = ''
                  void uploads.upload(files, cwd)
                }}
              />
            </>
          )}
        </div>
        {uploads.view}
        <div role="tree" aria-label="File tree">
          <Dir
            employeeId={employeeId}
            dir="/"
            depth={0}
            selected={path}
            expanded={expanded}
            refresh={refresh}
            onToggle={onToggle}
            onEntries={onEntries}
          />
        </div>
        <p className="mt-auto px-1 text-tiny text-fg-quaternary max-md:hidden">{note}</p>
      </nav>
      <section className="flex min-w-0 flex-1 flex-col md:overflow-hidden">
        <Crumbs employeeId={employeeId} name={emp?.data.name ?? employeeId} path={path} dir={dir} />
        <div className="min-h-0 flex-1 md:overflow-auto">
          <div className="mx-auto w-full max-w-[1200px] px-4 py-5 md:px-6">
            {dir ? (
              <DirectoryView employeeId={employeeId} path={path} refresh={refresh} />
            ) : (
              <FileView key={path} employeeId={employeeId} path={path} permission={permission} canWrite={canWrite(path)} />
            )}
            {/* On a phone the tree above scrolls in a short box: the note would be cut off there. */}
            <p className="mt-6 text-micro text-fg-quaternary md:hidden" data-testid="files-note">
              {note}
            </p>
          </div>
        </div>
      </section>
    </>
  )
}

/**
 * Each employee's own filesystem: browse, preview, edit and upload. Every file and folder has its own
 * URL, `/files/<employee>/<path>` (a folder ends with `/`), so back and forward work and links can be
 * shared; the older `?employee=&path=` form redirects there.
 */
export function FilesPage() {
  const { employees, current } = useEmployees()
  const params = useParams()
  const [search] = useSearchParams()
  const location = useLocation()
  const employeeId = params.employeeId
  if (!employeeId) {
    const emp = search.get('employee') ?? current?.id ?? employees[0]?.id
    const p = search.get('path')
    return emp ? (
      <Navigate replace to={`${filesHref(emp, p ?? '/', !p || p.endsWith('/'))}${location.hash}`} />
    ) : (
      <Page title="Files" icon={<FileText />}>
        <LoadingRows />
      </Page>
    )
  }
  const { path, dir } = parseFilesSplat(params['*'])
  return (
    <Page title="Files" icon={<FileText />} className="flex flex-col overflow-auto md:flex-row md:overflow-hidden">
      <EmployeeFiles key={employeeId} employeeId={employeeId} path={path} dir={dir} />
    </Page>
  )
}
