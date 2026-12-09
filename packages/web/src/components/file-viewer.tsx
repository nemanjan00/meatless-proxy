import type { FileContent } from '@mp/api'
import { Check, Copy, Download, FileQuestion, Pencil, WrapText } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { CodeView } from '@/components/code-view.tsx'
import { copyText } from '@/components/copy.tsx'
import { DelimitedTable, JsonTree } from '@/components/data-file.tsx'
import { FileTypeIcon } from '@/components/file-icon.tsx'
import { base64ToBytes } from '@/components/file-upload.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useApi } from '@/lib/api.tsx'
import { formatBytes } from '@/lib/environments.ts'
import {
  baseName,
  extOf,
  filesHref,
  firstPart,
  isRelativeLink,
  languageName,
  languageOf,
  PREVIEW_CHUNK_BYTES,
  type PreviewKind,
  previewKind,
  resolvePath,
} from '@/lib/files.ts'
import { agoPhrase, expiresPhrase, formatDateTime } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

const versionOpt = (version: number | undefined) => (version !== undefined ? { version } : {})

/** Saves bytes as a file. */
function saveBytes(bytes: Uint8Array<ArrayBuffer>, name: string) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

const bytesOf = (f: FileContent) => (f.encoding === 'base64' ? base64ToBytes(f.content) : new TextEncoder().encode(f.content))
const sizeOf = (f: FileContent) =>
  f.size ?? (f.encoding === 'base64' ? Math.floor((f.content.length * 3) / 4) : new TextEncoder().encode(f.content).length)

/** The views a kind of file has: the rendered one first. */
const MODES: Partial<Record<PreviewKind, { id: string; label: string }[]>> = {
  markdown: [
    { id: 'preview', label: 'Preview' },
    { id: 'source', label: 'Source' },
  ],
  csv: [
    { id: 'table', label: 'Table' },
    { id: 'source', label: 'Source' },
  ],
  tsv: [
    { id: 'table', label: 'Table' },
    { id: 'source', label: 'Source' },
  ],
  json: [
    { id: 'tree', label: 'Tree' },
    { id: 'source', label: 'Source' },
  ],
}

/** What kind of file it is, in words, for the header. */
function kindLabel(kind: PreviewKind, f: FileContent): string {
  const ext = extOf(f.path).toUpperCase()
  switch (kind) {
    case 'image':
      return `${f.mime?.replace('image/', '').toUpperCase() ?? ext} image`
    case 'video':
      return `${f.mime === 'video/mp4' ? 'MP4' : 'WebM'} video`
    case 'pdf':
      return 'PDF document'
    case 'svg':
      return 'SVG image'
    case 'markdown':
      return 'Markdown'
    case 'csv':
      return 'CSV'
    case 'tsv':
      return 'TSV'
    case 'json':
      return 'JSON'
    case 'binary':
      return ext ? `${ext} file` : 'Binary file'
    default: {
      const lang = languageOf(f.path, f.content.slice(0, 100))
      return lang === 'text' ? (ext ? `${ext} file` : 'Text') : languageName(lang)
    }
  }
}

function IconAction({
  label,
  onClick,
  pressed,
  children,
  testId,
}: {
  label: string
  onClick(): void
  pressed?: boolean
  children: ReactNode
  testId?: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          {...(pressed !== undefined ? { 'aria-pressed': pressed } : {})}
          onClick={onClick}
          data-testid={testId}
          className={cn('text-fg-tertiary hover:text-foreground', pressed && 'bg-secondary text-foreground')}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** A choice of views (Preview / Source): one segmented control. */
function Segmented({
  options,
  value,
  onChange,
}: {
  options: { id: string; label: string }[]
  value: string
  onChange(v: string): void
}) {
  return (
    <div className="flex h-7 items-center rounded-md border bg-level-1 p-0.5" data-testid="view-switch">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn(
            'h-full rounded-[4px] px-2 text-micro text-fg-tertiary transition-quick hover:text-foreground',
            value === o.id && 'bg-secondary text-foreground shadow-[0_1px_2px_#0000001a]',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/**
 * A file of an employee's filesystem: a header (icon, name, kind, size, when it changed, when it expires)
 * with its actions, then the preview its kind gets: highlighted source with line numbers, rendered
 * markdown, a CSV/TSV table, a JSON tree, an image or PDF inline, or a card to download what can't be shown.
 * Text over 256 KB shows its start, with "Load more". Text files the viewer may write can be edited.
 */
export function FileViewer({
  employeeId,
  file,
  readOnly,
  badges,
  onSaved,
}: {
  employeeId: string
  file: FileContent
  readOnly: boolean
  badges?: ReactNode
  onSaved(next: FileContent): void
}) {
  const api = useApi()
  const kind = previewKind(file)
  const name = baseName(file.path)
  const text = file.encoding === 'base64' ? null : file.content
  const modes = MODES[kind]
  const [mode, setMode] = useState(modes?.[0]?.id ?? 'source')
  const [wrap, setWrap] = useState(() => kind === 'markdown' || ['txt', 'log', ''].includes(extOf(file.path)))
  const [limit, setLimit] = useState(PREVIEW_CHUNK_BYTES)
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])
  const part = useMemo(() => (text === null ? null : firstPart(text, limit)), [text, limit])
  const showingSource = text !== null && (mode === 'source' || !modes)
  const size = sizeOf(file)

  const save = async () => {
    if (draft === null) return
    setSaving(true)
    try {
      const next = await api.writeFile(employeeId, file.path, draft, file.version)
      onSaved(next)
      setDraft(null)
      toast('Saved', { description: file.path })
    } catch (e) {
      toast('Couldn’t save', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setSaving(false)
    }
  }

  /** Relative links in a markdown file open the files next to it; images show from them. */
  const dir = file.path.slice(0, file.path.lastIndexOf('/')) || '/'
  const resolveUrl = (url: string, k: 'link' | 'image') => {
    if (!isRelativeLink(url)) return url
    const [p = ''] = url.split(/[?#]/)
    const target = resolvePath(dir, decodeURI(p))
    return k === 'image' ? api.fileUrl(employeeId, target) : filesHref(employeeId, target, p.endsWith('/'))
  }

  let body: ReactNode
  if (draft !== null)
    body = (
      <div className="flex flex-col gap-2">
        <Textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save()
            if (e.key === 'Escape') setDraft(null)
          }}
          className="min-h-[60vh] font-mono text-micro leading-5"
          aria-label="Edit file"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setDraft(null)}>
            Discard <Kbd>Esc</Kbd>
          </Button>
          <Button size="sm" onClick={save} disabled={saving}>
            Save <Kbd className="bg-white/15 text-white">⌘↵</Kbd>
          </Button>
        </div>
      </div>
    )
  else if (kind === 'image') body = <ImageFile employeeId={employeeId} file={file} name={name} />
  else if (kind === 'video') body = <VideoFile employeeId={employeeId} file={file} />
  else if (kind === 'pdf') body = <PdfFile file={file} name={name} />
  else if (kind === 'binary') body = <BinaryCard file={file} name={name} size={size} />
  else if (text !== null && part) {
    if (mode === 'preview')
      body = (
        <div className="rounded-xl border bg-background px-6 py-5 md:px-10 md:py-8" data-testid="markdown-preview">
          <Markdown text={part.shown} resolveUrl={resolveUrl} highlightCode className="prose-flush max-w-[720px]" />
        </div>
      )
    else if (mode === 'table') body = <DelimitedTable text={part.shown} sep={kind === 'tsv' ? '\t' : ','} />
    else if (mode === 'tree') body = <JsonBody text={text} onSource={() => setMode('source')} />
    else {
      const source = kind === 'json' ? prettyJson(part.shown, part.more) : part.shown
      body = (
        <CodeView
          text={source}
          lang={languageOf(file.path, text.slice(0, 100))}
          wrap={wrap}
          className="max-h-[calc(100svh-15rem)]"
        />
      )
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="file-viewer" data-kind={kind}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-full items-start gap-3 sm:basis-0">
          <FileTypeIcon name={name} className="mt-0.5 size-6" />
          <div className="min-w-0">
            <h2 className="truncate font-semibold text-title1 text-foreground" title={file.path}>
              {name}
            </h2>
            <div className="text-micro text-fg-tertiary" data-testid="file-meta">
              <span>{kindLabel(kind, file)}</span>
              {kind === 'image' && file.width && file.height ? (
                <span>
                  {' · '}
                  {file.width} × {file.height}
                </span>
              ) : null}
              <span>
                {' · '}
                {formatBytes(size)}
              </span>
              {file.updatedAt && (
                <span title={formatDateTime(file.updatedAt)}>
                  {' · '}modified {agoPhrase(file.updatedAt)}
                </span>
              )}
              <span>
                {' · '}v{file.version}
              </span>
              {file.expiresAt && (
                <span title={formatDateTime(file.expiresAt)} data-testid="file-expiry" className="text-[#fc7840]">
                  {' · '}
                  {expiresPhrase(file.expiresAt)}
                </span>
              )}
              {badges}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {modes && draft === null && <Segmented options={modes} value={mode} onChange={setMode} />}
          {showingSource && draft === null && (
            <IconAction
              label={wrap ? 'Don’t wrap lines' : 'Wrap lines'}
              pressed={wrap}
              onClick={() => setWrap(!wrap)}
              testId="wrap-toggle"
            >
              <WrapText />
            </IconAction>
          )}
          {text !== null && draft === null && (
            <IconAction
              label={copied ? 'Copied' : 'Copy contents'}
              onClick={async () => {
                if (await copyText(text)) setCopied(true)
                else toast('Couldn’t copy: select the text and copy it by hand')
              }}
            >
              {copied ? <Check className="text-[#27a644]" /> : <Copy />}
            </IconAction>
          )}
          <IconAction label="Download" onClick={() => saveBytes(bytesOf(file), name)} testId="download">
            <Download />
          </IconAction>
          {text !== null && !readOnly && draft === null && (
            <Button variant="secondary" size="sm" onClick={() => setDraft(text)} className="ml-1">
              <Pencil />
              Edit
            </Button>
          )}
        </div>
      </div>
      {kind === 'svg' && draft === null && (
        <p className="text-micro text-fg-tertiary" data-testid="svg-file">
          SVG image · {formatBytes(size)} · shown as text, since an SVG can carry scripts. Download it to view it.
        </p>
      )}
      {body}
      {part?.more && draft === null && (
        <div
          className="flex items-center gap-2 rounded-lg border border-dashed px-4 py-2 text-micro text-fg-tertiary"
          data-testid="load-more"
        >
          <span className="flex-1">
            Showing the first {formatBytes(part.shown.length)} of {formatBytes(size)}.
          </span>
          <Button variant="secondary" size="xs" onClick={() => setLimit((n) => n + PREVIEW_CHUNK_BYTES * 4)}>
            Load more
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setLimit(Number.POSITIVE_INFINITY)}>
            Load all
          </Button>
        </div>
      )}
    </div>
  )
}

/** JSON pretty-printed: the whole of it when it parses, else as it is. */
function prettyJson(text: string, partial: boolean): string {
  if (partial) return text
  try {
    return `${JSON.stringify(JSON.parse(text), null, 2)}\n`
  } catch {
    return text
  }
}

function JsonBody({ text, onSource }: { text: string; onSource(): void }) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(text) as unknown }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  }, [text])
  if (!parsed.ok)
    return (
      <div className="flex items-center gap-3 rounded-xl border bg-level-1 px-4 py-3 text-fg-tertiary" data-testid="json-invalid">
        <span className="flex-1">Not valid JSON: {parsed.error}</span>
        <Button variant="secondary" size="sm" onClick={onSource}>
          Show source
        </Button>
      </div>
    )
  return <JsonTree value={parsed.value} />
}

/** A PNG, JPEG, GIF or WebP (by its bytes): scaled to fit on a checkerboard. */
function ImageFile({ employeeId, file, name }: { employeeId: string; file: FileContent; name: string }) {
  const api = useApi()
  return (
    <div
      className="flex justify-center rounded-xl border bg-level-1 bg-[length:16px_16px] bg-[conic-gradient(var(--bg-level-3)_25%,transparent_0_50%,var(--bg-level-3)_0_75%,transparent_0)] p-4"
      data-testid="image-file"
    >
      <img
        src={api.fileUrl(employeeId, file.path, versionOpt(file.version))}
        alt={name}
        decoding="async"
        className="max-h-[70vh] max-w-full object-contain"
        data-testid="image-preview"
      />
    </div>
  )
}

/** A WebM or MP4 (by its bytes), with the browser's own controls, streamed from the raw endpoint. */
function VideoFile({ employeeId, file }: { employeeId: string; file: FileContent }) {
  const api = useApi()
  return (
    <div className="flex justify-center rounded-xl border bg-level-1 p-4" data-testid="video-file">
      {/* biome-ignore lint/a11y/useMediaCaption: a silent screen recording has nothing to caption */}
      <video
        src={api.fileUrl(employeeId, file.path, versionOpt(file.version))}
        controls
        preload="metadata"
        className="max-h-[70vh] max-w-full rounded-lg"
        data-testid="video-preview"
      />
    </div>
  )
}

/** A PDF, in the browser's own viewer, from the bytes already loaded (a blob URL of this page). */
function PdfFile({ file, name }: { file: FileContent; name: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([bytesOf(file)], { type: 'application/pdf' }))
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])
  return url ? (
    <iframe
      src={url}
      title={name}
      className="h-[calc(100svh-14rem)] min-h-96 w-full rounded-xl border bg-level-1"
      data-testid="pdf-preview"
    />
  ) : null
}

/** A file that can't be shown: what it is, and a download. */
function BinaryCard({ file, name, size }: { file: FileContent; name: string; size: number }) {
  return (
    <div
      className="flex flex-col items-center gap-3 rounded-xl border bg-level-1 px-6 py-12 text-center"
      data-testid="binary-file"
    >
      <FileQuestion className="size-8 text-fg-quaternary" aria-hidden />
      <div>
        <p className="font-medium text-foreground">Can’t preview this file</p>
        <p className="text-micro text-fg-tertiary">
          Binary file · {formatBytes(size)}
          {file.mime && file.mime !== 'application/octet-stream' ? ` · ${file.mime}` : ''}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={() => saveBytes(bytesOf(file), name)}>
        <Download />
        Download
      </Button>
    </div>
  )
}
