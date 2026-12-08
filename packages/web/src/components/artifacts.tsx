import {
  ARTIFACT_BRIDGE_VERSION,
  type ArtifactCapabilities,
  type ArtifactDetail,
  type ArtifactDoc,
  type ArtifactKind,
  type ArtifactOpen,
  type ArtifactSummary,
  artifactLinksIn,
  channels,
} from '@mp/api'
import {
  AppWindow,
  BarChart3,
  Building2,
  Database,
  Download,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Globe,
  Link2,
  type LucideIcon,
  Lock,
  MessageCircleQuestion,
  NotebookText,
  Paperclip,
  PenLine,
  Presentation,
  SquarePen,
  UserRound,
  Users,
  X,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { CopyButton } from '@/components/copy.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useApi, useLive, useLiveStatus, useLoad, useOptionalApi } from '@/lib/api.tsx'
import { bridgeError, createRateLimiter, parseBridgeRequest } from '@/lib/artifact-bridge.ts'
import { formatDateTime, timeAgo } from '@/lib/format.ts'
import { useTheme } from '@/lib/theme.tsx'
import { cn } from '@/lib/utils.ts'

/**
 * The sandbox of an artifact frame: scripts, links to new tabs, downloads and dialogs, and never
 * `allow-same-origin`: the page runs as an opaque origin even on the artifact origin (docs/spec.md#artifacts).
 */
export const ARTIFACT_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals'

/** How each kind is named and drawn. */
const KINDS: Record<ArtifactKind, { label: string; icon: LucideIcon }> = {
  data: { label: 'Data', icon: BarChart3 },
  doc: { label: 'Doc', icon: NotebookText },
  sheet: { label: 'Sheet', icon: FileSpreadsheet },
  slides: { label: 'Slides', icon: Presentation },
  form: { label: 'Form', icon: SquarePen },
  whiteboard: { label: 'Whiteboard', icon: PenLine },
  html: { label: 'Page', icon: AppWindow },
  markdown: { label: 'Document', icon: FileText },
  file: { label: 'File', icon: FileIcon },
}

const kindOf = (kind: ArtifactKind) => KINDS[kind] ?? KINDS.file

/** An artifact's kind as a word: Data, Doc, Sheet, Slides, Form, Page, Document, File. */
export const kindLabel = (kind: ArtifactKind) => kindOf(kind).label

/** An artifact's kind as an icon. */
export function ArtifactIcon({ kind, className }: { kind: ArtifactKind; className?: string }) {
  const Icon = kindOf(kind).icon
  return <Icon className={cn('size-4 shrink-0 text-fg-tertiary', className)} aria-hidden />
}

/** The kind as a small badge. */
export function KindBadge({ kind, className }: { kind: ArtifactKind; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center gap-1 rounded-sm border bg-level-1 px-1.5 text-tiny font-medium text-fg-secondary',
        className,
      )}
      data-testid="kind-badge"
    >
      <ArtifactIcon kind={kind} className="size-3" />
      {kindLabel(kind)}
    </span>
  )
}

/** A hue from the id, so artifacts of one kind don't all look the same. Stays near the indigo accent. */
function hueOf(id: string): number {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return 215 + (h % 80)
}

/**
 * A thumbnail: the picture of its page the server took (`src`, docs/spec.md "Page thumbnails"), else a small drawing
 * of the kind (bars for data, lines of text for a doc, a grid for a sheet, a 16:9 frame for slides, fields for a form,
 * a browser frame for a page): while the picture is pending, when it failed or doesn't load, or thumbnails are off.
 */
export function ArtifactThumb({
  kind,
  id,
  src,
  className,
}: {
  kind: ArtifactKind
  id: string
  src?: string | undefined
  className?: string
}) {
  const [broken, setBroken] = useState<string | null>(null)
  if (src && broken !== src)
    return (
      <img
        src={src}
        alt={`${kindLabel(kind)} preview`}
        loading="lazy"
        decoding="async"
        onError={() => setBroken(src)}
        className={cn('block h-32 w-full bg-level-2 object-cover object-top', className)}
        data-testid="artifact-thumb-image"
      />
    )
  return <DrawnThumb kind={kind} id={id} {...(className ? { className } : {})} />
}

/** The drawn placeholder of an artifact's kind. */
function DrawnThumb({ kind, id, className }: { kind: ArtifactKind; id: string; className?: string }) {
  const hue = hueOf(id)
  const accent = `hsl(${hue} 60% 62%)`
  const soft = `hsl(${hue} 55% 62% / 0.22)`
  const line = 'var(--fg-quaternary)'
  const faint = 'var(--border)'
  let body: ReactNode
  switch (kind) {
    case 'data':
      body = (
        <>
          {[0, 1, 2].map((i) => (
            <rect key={i} x={14 + i * 40} y={14} width={34} height={16} rx={3} fill="none" stroke={faint} />
          ))}
          {[18, 28, 22, 36, 30, 44, 40]
            .map((h, i) => ({ h, x: 16 + i * 16, hot: i === 5 }))
            .map(({ h, x, hot }) => (
              <rect key={x} x={x} y={86 - h} width={10} height={h} rx={2} fill={hot ? accent : soft} />
            ))}
        </>
      )
      break
    case 'sheet':
      body = (
        <>
          <rect x={14} y={14} width={124} height={10} rx={2} fill={soft} />
          {[0, 1, 2, 3, 4].map((r) => (
            <line key={r} x1={14} x2={138} y1={34 + r * 12} y2={34 + r * 12} stroke={faint} />
          ))}
          {[45, 76, 107].map((x) => (
            <line key={x} x1={x} x2={x} y1={14} y2={86} stroke={faint} />
          ))}
          <rect x={77} y={47} width={29} height={10} fill="none" stroke={accent} strokeWidth={1.5} />
        </>
      )
      break
    case 'slides':
      body = (
        <>
          <rect x={22} y={14} width={108} height={61} rx={4} fill="none" stroke={line} />
          <rect x={36} y={34} width={56} height={6} rx={2} fill={accent} />
          <rect x={36} y={45} width={38} height={4} rx={2} fill={soft} />
          {[0, 1, 2, 3].map((i) => (
            <circle key={i} cx={64 + i * 8} cy={84} r={2} fill={i === 0 ? accent : faint} />
          ))}
        </>
      )
      break
    case 'whiteboard':
      body = (
        <>
          <rect x={22} y={18} width={30} height={30} rx={2} fill={soft} />
          <rect x={98} y={52} width={30} height={30} rx={2} fill={accent} />
          <ellipse cx={92} cy={30} rx={18} ry={11} fill="none" stroke={line} />
          <path d="M52 33 C 72 34, 80 60, 98 66" fill="none" stroke={line} strokeWidth={1.5} />
          <path d="M28 76 q 12 -10 24 0 t 24 0" fill="none" stroke={faint} strokeWidth={2} />
        </>
      )
      break
    case 'form':
      body = (
        <>
          {[0, 1, 2].map((i) => (
            <g key={i}>
              <rect x={26} y={12 + i * 22} width={30} height={4} rx={2} fill={line} />
              <rect x={26} y={19 + i * 22} width={100} height={10} rx={3} fill="none" stroke={faint} />
            </g>
          ))}
          <rect x={26} y={80} width={34} height={10} rx={3} fill={accent} />
        </>
      )
      break
    case 'html':
      body = (
        <>
          <rect x={14} y={12} width={124} height={76} rx={5} fill="none" stroke={line} />
          <line x1={14} x2={138} y1={22} y2={22} stroke={faint} />
          {[0, 1, 2].map((i) => (
            <circle key={i} cx={20 + i * 5} cy={17} r={1.5} fill={line} />
          ))}
          <rect x={22} y={30} width={50} height={6} rx={2} fill={accent} />
          <rect x={22} y={42} width={108} height={36} rx={3} fill={soft} />
        </>
      )
      break
    case 'file':
      body = (
        <>
          <path d="M60 14h24l12 12v56H60z" fill="none" stroke={line} />
          <path d="M84 14v12h12" fill="none" stroke={line} />
          <rect x={66} y={50} width={24} height={4} rx={2} fill={accent} />
          <rect x={66} y={60} width={18} height={4} rx={2} fill={soft} />
        </>
      )
      break
    default:
      body = (
        <>
          <rect x={30} y={14} width={64} height={7} rx={2} fill={accent} />
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <rect key={i} x={30} y={30 + i * 9} width={i % 3 === 2 ? 60 : 92} height={4} rx={2} fill={i === 3 ? soft : faint} />
          ))}
        </>
      )
  }
  return (
    <svg
      viewBox="0 0 152 100"
      className={cn('block h-32 w-full bg-level-2 py-2', className)}
      role="img"
      aria-label={`${kindLabel(kind)} thumbnail`}
      data-testid="artifact-thumb"
    >
      {body}
    </svg>
  )
}

/** Who can see it, as an icon and the short label. */
export function AccessLabel({ access, className }: { access: ArtifactSummary['access']; className?: string }) {
  const Icon =
    access.level === 'public' ? Globe : access.level === 'company' ? Building2 : access.level === 'shared' ? Users : Lock
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1 text-micro text-fg-tertiary', className)} title={access.label}>
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{access.label}</span>
    </span>
  )
}

/** What a page may do at run time, as short phrases (the share dialog and the capability chips). */
export function capabilityList(
  c: ArtifactCapabilities | undefined,
): { key: string; label: string; text: string; icon: LucideIcon }[] {
  if (!c) return []
  const out: { key: string; label: string; text: string; icon: LucideIcon }[] = []
  if (c.db) out.push({ key: 'db', label: 'Database', text: 'Viewers can save data to it', icon: Database })
  if (c.viewer) out.push({ key: 'viewer', label: 'Viewer', text: 'It knows who is viewing', icon: UserRound })
  if (c.files) out.push({ key: 'files', label: 'Files', text: 'Viewers can upload files', icon: Paperclip })
  if (c.ask)
    out.push({ key: 'ask', label: 'Questions', text: 'Viewers can ask the employee questions', icon: MessageCircleQuestion })
  return out
}

/** The capability chips of an artifact. */
export function CapabilityChips({ capabilities }: { capabilities: ArtifactCapabilities | undefined }) {
  const list = capabilityList(capabilities)
  if (!list.length) return null
  return (
    <span className="flex flex-wrap gap-1" data-testid="capability-chips">
      {list.map(({ key, label, text, icon: Icon }) => (
        <span
          key={key}
          title={text}
          className="inline-flex h-5 items-center gap-1 rounded-full border bg-level-1 px-2 text-micro text-fg-secondary"
        >
          <Icon className="size-3 text-fg-tertiary" aria-hidden />
          {label}
        </span>
      ))}
    </span>
  )
}

/**
 * The artifact itself, in a sandboxed frame on the artifact origin: each load asks the API for a fresh short-lived link
 * for you (`POST /api/artifacts/:id/open`), which the artifact origin exchanges for your access to that version.
 *
 * The frame also hosts the page's runtime bridge (docs/spec.md#artifact-runtime): it relays the page's `postMessage`
 * requests (checked by `parseBridgeRequest`, rate limited) to the API as you, for this artifact only, tells the page
 * the theme, and when a newer version is published while you look at the latest, it keeps the page's state
 * (`hot.snapshot`), reloads it at a quiet moment and hands the state to the new page (`hot.data`).
 */
export function ArtifactFrame({
  artifact,
  version,
  latest,
  className,
}: {
  artifact: Pick<ArtifactDetail, 'id' | 'title' | 'viewable'>
  version?: number
  /** The artifact's current version: when it grows while the frame shows the latest, the page reloads with it. */
  latest?: number
  className?: string
}) {
  const api = useApi()
  const { resolved: theme } = useTheme()
  const [open, setOpen] = useState<ArtifactOpen | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const seq = useRef(0)
  const frame = useRef<HTMLIFrameElement | null>(null)
  const openRef = useRef<ArtifactOpen | null>(null)
  openRef.current = open
  const limiter = useRef(createRateLimiter())
  /** Whether the page now in the frame said hello (it runs the SDK): only then does it get theme pushes. */
  const greeted = useRef(false)
  const lastTraffic = useRef(0)
  const snapshots = useRef(new Map<string, (data: unknown) => void>())
  const hotData = useRef<{ data: unknown } | null>(null)
  const themeRef = useRef(theme)
  themeRef.current = theme
  // A whiteboard in the frame: its changes and cursors come over the live connection, and are handed to the page.
  const [board, setBoard] = useState(false)
  const liveStatus = useLiveStatus()

  const load = useCallback(async () => {
    if (!artifact.viewable) return
    const n = ++seq.current
    try {
      const o = await api.openArtifact(artifact.id, version ? { version } : {})
      if (n !== seq.current) return
      greeted.current = false
      setOpen(o)
      setError(null)
    } catch (e) {
      if (n === seq.current) setError(e instanceof Error ? e : new Error(String(e)))
    }
  }, [api, artifact.id, artifact.viewable, version])
  useEffect(() => {
    load()
  }, [load])

  // '*': the page is an opaque origin (a sandbox without same-origin), which can't be named as a target. Only the
  // window in this frame gets it.
  const post = useCallback((msg: Record<string, unknown>) => {
    frame.current?.contentWindow?.postMessage({ vegan: ARTIFACT_BRIDGE_VERSION, ...msg }, '*')
  }, [])

  useLive(
    board ? [channels.artifact(artifact.id)] : [],
    (e) => post({ event: 'board', topic: e.topic, payload: e.payload as unknown as Record<string, unknown> }),
    ['artifact.board', 'artifact.board.presence'],
  )
  useEffect(() => {
    if (board) post({ event: 'board.live', on: liveStatus === 'open' })
  }, [board, liveStatus, post])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow
      // Only the page in this frame: never another window, frame or popup, whatever the message says.
      if (!win || e.source !== win) return
      const o = openRef.current
      if (e.origin !== 'null' && (!o || e.origin !== o.origin)) return
      const parsed = parseBridgeRequest(e.data)
      if (!parsed.ok) {
        if (parsed.id) post({ id: parsed.id, ok: false, error: { code: 'bad_request', message: parsed.error } })
        return
      }
      const { id, rpc, snapshot } = parsed.req
      lastTraffic.current = Date.now()
      if (snapshot) {
        snapshots.current.get(id)?.(snapshot.data)
        return
      }
      if (!rpc) return
      if (!limiter.current.take(rpc.op)) {
        post({ id, ok: false, error: { code: 'rate_limited', message: 'Too many requests: slow down.' } })
        return
      }
      // Always this frame's artifact: nothing in the message chooses which one.
      api.artifactRpc(artifact.id, rpc).then(
        (result) => {
          if (frame.current?.contentWindow !== win) return
          post({ id, ok: true, result })
          if (rpc.op === 'board.open') setBoard(true)
          if (rpc.op === 'hello') {
            greeted.current = true
            post({ event: 'theme', theme: themeRef.current })
            if (hotData.current) {
              post({ event: 'hot.data', data: hotData.current.data })
              hotData.current = null
            }
          }
        },
        (err: unknown) => {
          if (frame.current?.contentWindow === win) post({ id, ok: false, error: bridgeError(err) })
        },
      )
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [api, artifact.id, post])

  useEffect(() => {
    if (greeted.current) post({ event: 'theme', theme })
  }, [theme, post])

  /** Reloads the page keeping its state: asks it for a snapshot, waits for a quiet moment, hands the snapshot over. */
  const reloadKeeping = useCallback(
    async (alive: () => boolean) => {
      let data: unknown
      if (greeted.current) {
        const id = `hot-${Math.random().toString(36).slice(2, 10)}`
        data = await new Promise<unknown>((resolve) => {
          const t = setTimeout(() => resolve(undefined), 1000)
          snapshots.current.set(id, (d) => {
            clearTimeout(t)
            resolve(d)
          })
          post({ event: 'hot.snapshot', id })
        })
        snapshots.current.delete(id)
      }
      const until = Date.now() + 30_000
      while (alive() && Date.now() - lastTraffic.current < 2000 && Date.now() < until)
        await new Promise((r) => setTimeout(r, 250))
      if (!alive()) return false
      hotData.current = data === undefined ? null : { data }
      await load()
      return true
    },
    [load, post],
  )

  // A newer version while showing the latest: keep the page's state, reload at a quiet moment, hand the state over.
  const prevLatest = useRef(latest)
  useEffect(() => {
    const prev = prevLatest.current
    prevLatest.current = latest
    if (version !== undefined || latest === undefined || prev === undefined || latest <= prev) return
    let live = true
    reloadKeeping(() => live).then((done) => {
      if (done) toast(`Updated to v${latest}`)
    })
    return () => {
      live = false
    }
  }, [latest, version, reloadKeeping])

  // The frame's path lives 30 minutes: open it again (keeping the page's state) before it runs out, checked every
  // minute and whenever the window gets focus.
  useEffect(() => {
    const exp = open?.pathExpiresAt ? Date.parse(open.pathExpiresAt) : Number.NaN
    if (Number.isNaN(exp)) return
    let live = true
    let busy = false
    const check = () => {
      if (busy || !live || Date.now() < exp - 5 * 60_000) return
      busy = true
      reloadKeeping(() => live).finally(() => {
        busy = false
      })
    }
    const timer = setInterval(check, 60_000)
    window.addEventListener('focus', check)
    return () => {
      live = false
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [open, reloadKeeping])

  if (!artifact.viewable)
    return <EmptyState text="Artifacts can't be opened here: the preview listener is off (PREVIEW_PORT is 0)." />
  if (error) return <ErrorState error={error} retry={load} />
  if (!open) return <div className={cn('animate-pulse rounded-lg bg-level-1', className)} aria-busy="true" />
  return (
    <iframe
      ref={frame}
      key={open.url}
      src={open.url}
      title={artifact.title}
      // Never allow-same-origin: the page is an opaque origin, with no cookies or storage of the artifact origin.
      sandbox={ARTIFACT_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      className={cn('rounded-lg border bg-white', className)}
      data-testid="artifact-frame"
    />
  )
}

const LINK_STYLE_KEY = 'vegan.artifacts.linkWithDashboard'

/** Whether the share dialog copies the dashboard link (vegan around it) rather than the artifact's own; per viewer. */
function readLinkStyle(): boolean {
  try {
    return window.localStorage.getItem(LINK_STYLE_KEY) === '1'
  } catch {
    return false
  }
}

function writeLinkStyle(on: boolean) {
  try {
    window.localStorage.setItem(LINK_STYLE_KEY, on ? '1' : '0')
  } catch {
    // Storage can be off (a private window): the choice lasts this dialog only.
  }
}

/** The hand-off that opens an artifact in a tab of its own: the server binds that browser to it, never a raw token. */
export const artifactTabHref = (id: string, version?: number) =>
  `/a/${encodeURIComponent(id)}?open=1${version ? `&v=${version}` : ''}`

/** Opens a version in a new tab (through the hand-off), or downloads its page, with a fresh link each time. */
export function useArtifactActions(id: string, version?: number) {
  const api = useApi()
  const openTab = () => {
    window.open(artifactTabHref(id, version), '_blank', 'noopener,noreferrer')
  }
  const download = async () => {
    try {
      const o = await api.openArtifact(id, { ...(version ? { version } : {}), download: true })
      window.location.assign(o.url)
    } catch (e) {
      toast.error(`Couldn't download it: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { openTab, download }
}

interface Named {
  id: string
  name: string
  link?: string
}

/**
 * Who sees an artifact besides the person it was made for and admins: people, harness chat channels (their members),
 * and everyone signed in. A public link is asked for here and approved by an admin, when the deployment allows them.
 */
export function ShareDialog({
  artifact,
  open,
  onOpenChange,
  onSaved,
}: {
  artifact: ArtifactDetail
  open: boolean
  onOpenChange(open: boolean): void
  onSaved(next: ArtifactDetail): void
}) {
  const api = useApi()
  const [people, setPeople] = useState<Named[]>(artifact.sharing.contacts)
  const [channels, setChannels] = useState<Named[]>(artifact.sharing.channels)
  const [company, setCompany] = useState(artifact.sharing.company)
  const [busy, setBusy] = useState(false)
  const companyId = useId()
  useEffect(() => {
    if (!open) return
    setPeople(artifact.sharing.contacts)
    setChannels(artifact.sharing.channels)
    setCompany(artifact.sharing.company)
  }, [open, artifact])

  const save = async () => {
    setBusy(true)
    try {
      const next = await api.shareArtifact(artifact.id, {
        contacts: people.map((p) => p.id),
        channels: channels.map((c) => c.id),
        company,
      })
      onSaved(next)
      onOpenChange(false)
      toast('Sharing saved')
    } catch (e) {
      toast.error(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  const publicAction = async (action: 'create' | 'request' | 'approve' | 'revoke') => {
    setBusy(true)
    try {
      onSaved(await api.artifactPublic(artifact.id, action))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const chip = (p: Named, remove: () => void) => (
    <span key={p.id} className="inline-flex h-6 items-center gap-1 rounded-full border bg-secondary pr-1 pl-2 text-micro">
      {p.name}
      {p.link && <CopyButton value={p.link} label={`Copy personal link for ${p.name}`} className="size-4" />}
      <button type="button" onClick={remove} aria-label={`Remove ${p.name}`} className="rounded-full p-0.5 hover:bg-accent">
        <X className="size-3" />
      </button>
    </span>
  )
  const pub = artifact.public
  const caps = capabilityList(artifact.capabilities)
  const [framed, setFramed] = useState(readLinkStyle)
  const copyHref = framed || !artifact.url ? artifact.link : artifact.url
  const framedId = useId()
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-4 sm:max-w-[520px]" data-testid="share-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">Share “{artifact.title}”</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            {artifact.requesterName ? `${artifact.requesterName} and admins` : 'Admins'} can always open it. Add people, channels
            or everyone signed in.
          </DialogDescription>
        </DialogHeader>
        {caps.length > 0 && (
          <p
            className="flex items-start gap-2 rounded-lg bg-level-1 px-3 py-2 text-micro text-fg-secondary"
            data-testid="share-capabilities"
          >
            <Database className="mt-0.5 size-3.5 shrink-0 text-fg-tertiary" aria-hidden />
            <span>{caps.map((c) => c.text).join(' · ')}. Everyone you share it with can do this, as themselves.</span>
          </p>
        )}
        <section className="flex flex-col gap-2">
          <span className="text-micro font-medium text-fg-tertiary">People</span>
          {people.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {people.map((p) => chip(p, () => setPeople(people.filter((x) => x.id !== p.id))))}
            </div>
          )}
          <RecordPicker
            kinds={['contact']}
            placeholder="Add a person…"
            exclude={people.map((p) => p.id)}
            filter={(r) => (r.data as { kind?: string }).kind === 'person'}
            onPick={(o) => setPeople([...people, { id: o.id, name: o.label }])}
          />
        </section>
        <section className="flex flex-col gap-2">
          <span className="text-micro font-medium text-fg-tertiary">Channels (their members)</span>
          {channels.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {channels.map((c) => chip(c, () => setChannels(channels.filter((x) => x.id !== c.id))))}
            </div>
          )}
          <RecordPicker
            kinds={['channel']}
            placeholder="Add a channel…"
            exclude={channels.map((c) => c.id)}
            filter={(r) => (r.data as { dm?: boolean }).dm !== true}
            onPick={(o) => setChannels([...channels, { id: o.id, name: `#${o.label}` }])}
          />
        </section>
        <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
          <span className="flex items-center gap-2">
            <Building2 className="size-4 text-fg-tertiary" />
            <span>
              <label htmlFor={companyId} className="block text-mini">
                Everyone signed in
              </label>
              <span className="block text-micro text-fg-tertiary">The whole company can open it by link.</span>
            </span>
          </span>
          <Switch id={companyId} checked={company} onCheckedChange={setCompany} aria-label="Everyone signed in" />
        </div>
        <div className="flex flex-col gap-2 rounded-lg border px-3 py-2" data-testid="share-link">
          <div className="flex min-w-0 items-center justify-between gap-3">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Link2 className="size-4 shrink-0 text-fg-tertiary" />
              <span className="min-w-0">
                <span className="block text-mini">Link</span>
                <span className="block truncate text-micro text-fg-tertiary" data-testid="share-link-url">
                  {copyHref}
                </span>
              </span>
            </span>
            <CopyButton value={copyHref} label="Copy link" />
          </div>
          {artifact.url && (
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={framedId} className="text-micro text-fg-secondary">
                Show vegan around it
                <span className="block text-fg-tertiary">
                  {framed ? 'Opens in the dashboard: versions, sharing, data.' : 'Opens the artifact alone, full screen.'}
                </span>
              </label>
              <Switch
                id={framedId}
                checked={framed}
                onCheckedChange={(on) => {
                  setFramed(on)
                  writeLinkStyle(on)
                }}
                aria-label="Show vegan around it"
              />
            </div>
          )}
        </div>
        <div className="flex flex-col gap-2 rounded-lg border px-3 py-2" data-testid="public-link">
          <div className="flex min-w-0 items-center justify-between gap-3">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Globe className="size-4 shrink-0 text-fg-tertiary" />
              <span className="min-w-0">
                <span className="block text-mini">Anyone with the link</span>
                <span className="block text-micro text-fg-tertiary">
                  {!pub.enabled
                    ? 'Public links are off in this deployment (ARTIFACTS_PUBLIC_LINKS): an admin can turn them on.'
                    : pub.approvedAt
                      ? `Anyone with the link can view, without signing in${pub.views !== undefined ? ` · ${pub.views} ${pub.views === 1 ? 'view' : 'views'}` : ''}.`
                      : pub.requestedAt
                        ? `Asked ${timeAgo(pub.requestedAt)} ago: an admin approves it.`
                        : pub.approval && !artifact.canApprovePublic
                          ? 'Anyone with the link can view, without signing in, once an admin approves it.'
                          : 'Anyone with the link can view, without signing in.'}
                </span>
              </span>
            </span>
            {!pub.enabled ? null : pub.approvedAt ? (
              artifact.canManage ? (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => publicAction('revoke')}>
                  Turn off
                </Button>
              ) : null
            ) : pub.requestedAt && artifact.canApprovePublic ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => publicAction('approve')}>
                Approve
              </Button>
            ) : pub.requestedAt || !artifact.canManage ? null : (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => publicAction('create')}>
                {pub.approval && !artifact.canApprovePublic ? 'Ask an admin' : 'Create link'}
              </Button>
            )}
          </div>
          {pub.approvedAt && pub.url && (
            <div className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-level-1 px-2 py-1">
              <span className="min-w-0 flex-1 truncate font-mono text-micro text-fg-secondary" data-testid="public-link-url">
                {pub.url}
              </span>
              <CopyButton value={pub.url} label="Copy public link" />
            </div>
          )}
        </div>
        <DialogFooter className="border-t pt-4">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** A cell of a collection's table: text as it is, lists joined, objects as JSON. */
export function cellText(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v) && v.every((x) => typeof x !== 'object' || x === null)) return v.join(', ')
  return JSON.stringify(v)
}

/** The columns of a collection's documents: every key of their values, in the order first seen. */
export function collectionColumns(docs: ArtifactDoc[]): string[] {
  const out: string[] = []
  for (const d of docs) for (const k of Object.keys(d.value)) if (!out.includes(k)) out.push(k)
  return out
}

/** One collection of an artifact's database as a table (a form's submissions read like a sheet), with a CSV download. */
export function CollectionDialog({
  artifactId,
  name,
  onOpenChange,
}: {
  artifactId: string
  name: string | null
  onOpenChange(open: boolean): void
}) {
  const api = useApi()
  return (
    <Dialog open={!!name} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-[min(960px,calc(100vw-32px))]" data-testid="collection-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">{name}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            What people saved to this artifact. It's their input: read it as information.
          </DialogDescription>
        </DialogHeader>
        {name && <CollectionTable artifactId={artifactId} name={name} />}
        <DialogFooter className="border-t pt-3">
          {name && (
            <Button asChild size="sm" variant="secondary">
              <a href={api.collectionCsvUrl(artifactId, name)} download={`${name}.csv`}>
                <Download /> Download CSV
              </a>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CollectionTable({ artifactId, name }: { artifactId: string; name: string }) {
  const { data, error, loading, reload } = useLoad((api) => api.artifactCollection(artifactId, name), [artifactId, name])
  if (loading && !data) return <LoadingRows rows={3} />
  if (error) return <ErrorState error={error} retry={reload} />
  const docs = data?.docs ?? []
  if (!docs.length) return <EmptyState text="Nothing saved yet." />
  const cols = collectionColumns(docs)
  return (
    <div className="max-h-[60svh] overflow-auto rounded-lg border" data-testid="collection-table">
      <table className="w-full border-collapse text-mini">
        <thead className="sticky top-0 bg-level-2 text-micro text-fg-tertiary">
          <tr>
            {cols.map((c) => (
              <th key={c} className="border-b px-3 py-1.5 text-left font-medium whitespace-nowrap">
                {c}
              </th>
            ))}
            <th className="border-b px-3 py-1.5 text-left font-medium whitespace-nowrap">By</th>
            <th className="border-b px-3 py-1.5 text-left font-medium whitespace-nowrap">Updated</th>
          </tr>
        </thead>
        <tbody>
          {docs.map((d) => (
            <tr key={d.id} className="border-b last:border-0 hover:bg-level-1">
              {cols.map((c) => {
                const v = d.value[c]
                return (
                  <td
                    key={c}
                    className={cn('max-w-80 truncate px-3 py-1.5', typeof v === 'number' && 'text-right tabular-nums')}
                    title={cellText(v)}
                  >
                    {cellText(v)}
                  </td>
                )
              })}
              <td className="px-3 py-1.5 whitespace-nowrap text-fg-secondary">
                {d.updatedBy?.name ?? d.createdBy?.name ?? d.updatedBy?.id ?? ''}
              </td>
              <td className="px-3 py-1.5 whitespace-nowrap text-fg-tertiary" title={formatDateTime(d.updatedAt)}>
                {timeAgo(d.updatedAt)} ago
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** What the artifact's runtime holds, for managers: collections (each opens as a table), questions, uploads. */
export function ArtifactDataSection({ artifact }: { artifact: ArtifactDetail }) {
  const [open, setOpen] = useState<string | null>(null)
  const d = artifact.data
  if (!d) return null
  return (
    <section className="flex flex-col gap-1" data-testid="artifact-data">
      <span className="text-micro font-medium text-fg-tertiary">Data</span>
      {d.collections.length ? (
        <ul className="flex flex-col">
          {d.collections.map((c) => (
            <li key={c.name}>
              <button
                type="button"
                onClick={() => setOpen(c.name)}
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-mini hover:bg-level-1"
              >
                <Database className="size-3.5 shrink-0 text-fg-tertiary" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <span className="shrink-0 text-micro text-fg-quaternary tabular-nums">{c.docs}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="text-micro text-fg-quaternary">Nothing saved yet.</span>
      )}
      {(d.asks.pending > 0 || d.asks.answered > 0) && (
        <span className="text-micro text-fg-tertiary">
          Questions: {d.asks.pending} waiting, {d.asks.answered} answered
        </span>
      )}
      {d.files > 0 && (
        <span className="text-micro text-fg-tertiary">{d.files === 1 ? '1 file' : `${d.files} files`} uploaded</span>
      )}
      <CollectionDialog artifactId={artifact.id} name={open} onOpenChange={(o) => !o && setOpen(null)} />
    </section>
  )
}

/** One artifact as a card: what chat messages that link to one show, and the session's list. */
export function ArtifactCard({ artifact, footer }: { artifact: ArtifactSummary; footer?: ReactNode }) {
  return (
    <Link
      to={`/a/${artifact.id}`}
      className="flex max-w-md items-start gap-3 rounded-lg border bg-level-1 px-3 py-2 transition-quick hover:border-[var(--fg-quaternary)]"
      data-testid="artifact-card"
    >
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-tint">
        <ArtifactIcon kind={artifact.kind} className="text-[#828fff]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-mini font-medium text-foreground">{artifact.title}</span>
        {artifact.description && <span className="line-clamp-2 block text-micro text-fg-tertiary">{artifact.description}</span>}
        <span className="mt-0.5 flex min-w-0 items-center gap-2 text-micro text-fg-quaternary">
          <span className="truncate">
            {kindLabel(artifact.kind)} · {artifact.ownerName} · v{artifact.version} · {timeAgo(artifact.updatedAt)} ago
          </span>
          <AccessLabel access={artifact.access} />
        </span>
        {footer}
      </span>
    </Link>
  )
}

/**
 * Preview cards for the artifact links in a chat message (`…/a/art_…`), the ones you may see. Without the API (a
 * message rendered on its own) or for an artifact you may not open, nothing: the link stays a link.
 */
export function ArtifactLinkCards({ text }: { text: string }) {
  const api = useOptionalApi()
  const ids = artifactLinksIn(text).slice(0, 3)
  const key = ids.join(',')
  const [items, setItems] = useState<ArtifactSummary[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the joined ids
  useEffect(() => {
    if (!api || !ids.length) return
    let live = true
    Promise.all(ids.map((id) => api.artifact(id).catch(() => null))).then((xs) => {
      if (live) setItems(xs.filter((x): x is ArtifactDetail => !!x))
    })
    return () => {
      live = false
    }
  }, [api, key])
  if (!items.length) return null
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-testid="artifact-link-cards">
      {items.map((a) => (
        <ArtifactCard key={a.id} artifact={a} />
      ))}
    </div>
  )
}

/** What a session published, on its page. */
export function SessionArtifacts({ sessionId }: { sessionId: string }) {
  const { data } = useLoad((api) => api.listArtifacts({ sessionId }), [sessionId])
  if (!data?.length) return null
  return (
    <div className="flex flex-col gap-1.5" data-testid="session-artifacts">
      <span className="text-micro font-medium text-fg-tertiary">Artifacts</span>
      {data.map((a) => (
        <ArtifactCard key={a.id} artifact={a} />
      ))}
    </div>
  )
}

/** "Updated 3 hours ago", with the exact time on hover. */
export function Updated({ iso }: { iso: string }) {
  return (
    <span className="shrink-0 text-micro text-fg-quaternary tabular-nums" title={formatDateTime(iso)}>
      {timeAgo(iso)}
    </span>
  )
}
