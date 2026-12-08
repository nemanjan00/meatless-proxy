/**
 * The kit's whiteboard (`_kit/whiteboard.js`, built by `kit-build.ts`): tldraw as the canvas of `whiteboard`
 * artifacts, synced live through the harness (docs/spec.md#whiteboards). kit.js imports it only for whiteboards and
 * calls `window.kitWhiteboard.mount(host, options)`; everything reaches the harness through the page's runtime
 * (`window.vegan`), never directly. Cursors of people and of the employee are tldraw's collaborator cursors.
 */
import { getAssetUrls } from '@tldraw/assets/selfHosted'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  type Editor,
  InstancePresenceRecordType,
  type TLComponents,
  type TLRecord,
  type TLShapeId,
  Tldraw,
  atom,
  createTLCurrentUser,
  createTLStore,
  createUserId,
  useEditor,
  useValue,
} from 'tldraw'
import 'tldraw/tldraw.css'
import { BoardSync, type Pull, type Rec, type RemoteChange, SYNCED_TYPES } from './board-sync.ts'

interface Presence {
  session: string
  kind: string
  id: string
  name: string
  color: string
  cursor: { x: number; y: number } | null
  selection: string[]
  pageId: string
  employee?: boolean
}

interface ChangeView {
  id: string
  by: { kind: string; id: string; name?: string }
  summary: string
  undone?: boolean
}

interface OpenResult extends Pull {
  schema: Record<string, unknown>
  editable: boolean
  me: { session: string; id: string; name: string; color: string }
  owner: { id: string; name?: string; handles: string[] }
  presence: Presence[]
  changes: ChangeView[]
}

/** What the board needs from the page: the runtime's board calls and its pushes, the theme, downloads. */
export interface BoardRuntime {
  call<T>(op: string, args: Record<string, unknown>): Promise<T>
  /** Pushes from the harness (the artifact's live channel), when the page is framed by it. */
  onEvent(fn: (e: { topic: string; payload: Record<string, unknown> }) => void): () => void
  /** Whether pushes come (else the board long-polls). */
  live(): boolean
  onLive(fn: (on: boolean) => void): void
}

export interface BoardMountOptions {
  title: string
  runtime: BoardRuntime
  licenseKey?: string
  /** The kit's URL, for tldraw's fonts, icons and translations (`<kit>/tldraw/…`). */
  kitBase: string
  dark: boolean
  onTheme(fn: (dark: boolean) => void): void
  download(name: string, data: Blob): void
  /** Short messages for people (refused changes, the board unreachable). */
  notify(message: string, action?: { label: string; run(): void }): void
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')

function presenceRecord(p: Presence) {
  return InstancePresenceRecordType.create({
    id: InstancePresenceRecordType.createId(p.session),
    userId: createUserId(p.session),
    userName: p.employee ? `${p.name} (working)` : p.name,
    color: p.color,
    currentPageId: (p.pageId || 'page:page') as never,
    cursor: { x: p.cursor?.x ?? 0, y: p.cursor?.y ?? 0, type: 'default', rotation: 0 },
    selectedShapeIds: p.selection.filter((s) => s.startsWith('shape:')) as TLShapeId[],
    lastActivityTimestamp: Date.now(),
    chatMessage: p.employee ? 'Working on the board' : '',
  })
}

/** Mounts a board into `host`. Resolves once it shows; rejects when the harness can't open it. */
async function mount(host: HTMLElement, o: BoardMountOptions): Promise<{ editor: Editor }> {
  const rt = o.runtime
  const session = `s_${randomId()}`
  const open = await rt.call<OpenResult>('board.open', { session })
  const store = createTLStore()
  store.loadStoreSnapshot({
    store: Object.fromEntries(open.put.map((r) => [r.id, r])) as never,
    schema: open.schema as never,
  })
  const ownerName = open.owner.name ?? 'the employee'
  const handle = open.owner.handles[0]

  // ── Sync ────────────────────────────────────────────────────────────────
  const docIds = () =>
    store
      .allRecords()
      .filter((r) => SYNCED_TYPES.has(r.typeName))
      .map((r) => r.id as string)
  const apply = (put: Rec[], remove: string[], reset: boolean) => {
    store.mergeRemoteChanges(() => {
      if (reset) {
        const keep = new Set(put.map((r) => r.id))
        const gone = docIds().filter((id) => !keep.has(id) && !sync.busy(id))
        if (gone.length) store.remove(gone as never)
      }
      const have = remove.filter((id) => store.has(id as never))
      if (have.length) store.remove(have as never)
      if (put.length) store.put(put as unknown as TLRecord[])
    })
  }
  const sync = new BoardSync({
    session,
    push: (args) => rt.call('board.push', args as unknown as Record<string, unknown>),
    pull: (since, epoch) => rt.call('board.pull', { since, epoch }),
    apply,
    onError: (m) => o.notify(m),
  })
  sync.load(open)
  store.listen(
    ({ changes }) =>
      sync.local({
        added: Object.values(changes.added) as unknown as Rec[],
        updated: Object.values(changes.updated) as unknown as [Rec, Rec][],
        removed: Object.values(changes.removed) as unknown as Rec[],
      }),
    { source: 'user', scope: 'document' },
  )

  // ── Presence: others' cursors as tldraw collaborators ──────────────────
  const others = new Map<string, Presence>()
  const changes = atom<ChangeView[]>('employee changes', open.changes)
  const people = atom<Presence[]>('people', [])
  const showPresence = (list: Presence[], gone: string[] = [], replace = false) => {
    if (replace) for (const k of [...others.keys()]) if (!list.some((p) => p.session === k)) gone.push(k)
    for (const p of list) if (p.session !== session) others.set(p.session, p)
    for (const g of gone) others.delete(g)
    store.mergeRemoteChanges(() => {
      const ids = gone.map((g) => InstancePresenceRecordType.createId(g)).filter((id) => store.has(id))
      if (ids.length) store.remove(ids)
      const recs = list.filter((p) => p.session !== session).map(presenceRecord)
      if (recs.length) store.put(recs)
    })
    people.set([...others.values()])
  }
  showPresence(open.presence)
  // Cursors fade after a minute without news: refresh the ones still listed.
  setInterval(() => {
    const now = [...others.values()]
    if (now.length) showPresence(now)
  }, 20_000)

  const onChange = (c: RemoteChange & { change?: ChangeView; by?: ChangeView['by'] }) => {
    sync.remote(c)
    if (c.change && c.by?.kind === 'employee' && c.session !== session) {
      changes.set([...changes.get(), c.change].slice(-10))
      o.notify(c.change.summary, { label: 'Undo', run: () => undo(c.change!.id) })
    }
  }
  rt.onEvent((e) => {
    if (e.topic === 'artifact.board') onChange(e.payload as unknown as RemoteChange)
    else if (e.topic === 'artifact.board.presence')
      showPresence((e.payload.presence ?? []) as Presence[], [...((e.payload.gone ?? []) as string[])])
  })

  // Without pushes (a guest, or a tab of its own), a long poll.
  const poll = async () => {
    for (;;) {
      if (rt.live()) {
        // Pushed: a cheap check now and then, in case one went missing.
        await new Promise((r) => setTimeout(r, 5000))
        await sync.catchUp(false)
        continue
      }
      try {
        const got = await rt.call<Pull & { presence: Presence[] }>('board.pull', {
          since: sync.clock,
          epoch: sync.epoch,
          wait: 20_000,
        })
        sync.pulled(got)
        showPresence(got.presence, [], true)
      } catch {
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
  }
  void poll()
  rt.onLive((on) => {
    if (on) void sync.catchUp(false)
  })

  const undo = (change: string) =>
    rt.call('board.undo', { change }).then(
      () => o.notify('Undone'),
      (e: Error) => o.notify(e.message),
    )

  // ── The page ───────────────────────────────────────────────────────────
  const prefs = atom('user', {
    id: session,
    name: open.me.name,
    color: open.me.color,
    colorScheme: o.dark ? 'dark' : 'light',
  } as const)
  const user = createTLCurrentUser({ userPreferences: prefs as never, setUserPreferences: (p) => prefs.set(p as never) })
  o.onTheme((dark) => prefs.set({ ...prefs.get(), colorScheme: dark ? 'dark' : 'light' }))
  const assetUrls = getAssetUrls({ baseUrl: `${o.kitBase}tldraw` })

  let editorRef: Editor | null = null
  const ready = new Promise<Editor>((resolve) => {
    const Panel = () => (
      <BoardPanel
        rt={rt}
        people={people}
        changes={changes}
        ownerName={ownerName}
        handle={handle}
        editable={open.editable}
        o={o}
        undo={undo}
      />
    )
    const components: TLComponents = { SharePanel: Panel }
    const App = () => (
      <Tldraw
        store={store}
        user={user}
        licenseKey={o.licenseKey}
        assetUrls={assetUrls}
        components={components}
        maxAssetSize={400 * 1024}
        onMount={(editor) => {
          editorRef = editor
          // For the page's own scripts and checks (it's the page's board): window.kitBoardEditor.
          ;(globalThis as { kitBoardEditor?: Editor }).kitBoardEditor = editor
          if (!open.editable) editor.updateInstanceState({ isReadonly: true })
          if (open.put.some((r) => r.typeName === 'shape')) editor.zoomToFit({ animation: { duration: 0 } })
          // My cursor and selection, a few times a second at most.
          let last = 0
          let timer: ReturnType<typeof setTimeout> | null = null
          const send = () => {
            timer = null
            last = Date.now()
            const p = editor.inputs.currentPagePoint
            void rt
              .call('board.presence', {
                session,
                cursor: { x: Math.round(p.x), y: Math.round(p.y) },
                selection: editor.getSelectedShapeIds(),
                pageId: editor.getCurrentPageId(),
              })
              .catch(() => {})
          }
          const nudge = () => {
            if (timer) return
            timer = setTimeout(send, Math.max(0, 250 - (Date.now() - last)))
          }
          editor.on('event', (e) => {
            if (e.type === 'pointer' && e.name === 'pointer_move') nudge()
          })
          store.listen(nudge, { source: 'user', scope: 'session' })
          window.addEventListener('pagehide', () => void rt.call('board.presence', { session, gone: true }).catch(() => {}))
          resolve(editor)
        }}
      />
    )
    createRoot(host).render(<App />)
  })
  const editor = await ready
  void editorRef
  return { editor }
}

/** The board's own corner: who's here, Ask the employee, the employee's last change (Undo), Export. */
function BoardPanel(p: {
  rt: BoardRuntime
  people: ReturnType<typeof atom<Presence[]>>
  changes: ReturnType<typeof atom<ChangeView[]>>
  ownerName: string
  handle?: string | undefined
  editable: boolean
  o: BoardMountOptions
  undo(change: string): Promise<unknown>
}) {
  const editor = useEditor()
  const people = useValue('people', () => p.people.get(), [p.people])
  const changes = useValue('changes', () => p.changes.get(), [p.changes])
  const [asking, setAsking] = useState(false)
  const [question, setQuestion] = useState('')
  const [sending, setSending] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  useEffect(() => {
    if (!asking) setQuestion('')
  }, [asking])
  const last = [...changes].reverse().find((c) => !c.undone)
  const ask = async () => {
    setSending(true)
    try {
      await p.rt.call('board.ask', { text: question.trim(), selection: editor.getSelectedShapeIds() })
      p.o.notify(`Asked ${p.ownerName}: they'll reply on the board`)
      setAsking(false)
    } catch (e) {
      p.o.notify((e as Error).message)
    } finally {
      setSending(false)
    }
  }
  const exportAs = async (format: 'png' | 'svg') => {
    setExportOpen(false)
    const ids = editor.getSelectedShapeIds().length ? editor.getSelectedShapeIds() : [...editor.getCurrentPageShapeIds()]
    if (!ids.length) return p.o.notify('The board is empty')
    const name = (p.o.title || 'board').replace(/[^\w.\- ]+/g, '_').trim() || 'board'
    if (format === 'svg') {
      const svg = await editor.getSvgString(ids, { background: true, padding: 32 })
      if (svg) p.o.download(`${name}.svg`, new Blob([svg.svg], { type: 'image/svg+xml' }))
    } else {
      const img = await editor.toImage(ids, { format: 'png', background: true, padding: 32, scale: 2 })
      p.o.download(`${name}.png`, img.blob)
    }
  }
  return (
    <div className="vb-panel" data-testid="board-panel">
      <div className="vb-people" title="On the board">
        {people.slice(0, 5).map((x) => (
          <span
            key={x.session}
            className={`vb-avatar${x.employee ? ' vb-employee' : ''}`}
            title={x.employee ? `${x.name} is working on the board` : x.name}
            style={{ background: x.color }}
          >
            {x.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
      </div>
      {last && (
        <button type="button" className="vb-btn" title={last.summary} onClick={() => void p.undo(last.id)}>
          Undo {p.ownerName}'s change
        </button>
      )}
      {p.editable && (
        <button type="button" className="vb-btn vb-primary" aria-expanded={asking} onClick={() => setAsking(!asking)}>
          Ask {p.ownerName}
        </button>
      )}
      <div className="vb-menu">
        <button type="button" className="vb-btn" aria-expanded={exportOpen} onClick={() => setExportOpen(!exportOpen)}>
          Export
        </button>
        {exportOpen && (
          <div className="vb-pop" role="menu">
            <button type="button" role="menuitem" onClick={() => void exportAs('png')}>
              PNG image
            </button>
            <button type="button" role="menuitem" onClick={() => void exportAs('svg')}>
              SVG
            </button>
          </div>
        )}
      </div>
      {asking && (
        <form
          className="vb-ask"
          onSubmit={(e) => {
            e.preventDefault()
            void ask()
          }}
        >
          <p>
            {editor.getSelectedShapeIds().length
              ? `About the ${editor.getSelectedShapeIds().length} selected ${editor.getSelectedShapeIds().length === 1 ? 'shape' : 'shapes'}.`
              : 'Select shapes to ask about them.'}
            {p.handle ? ` Or write @${p.handle} in a note.` : ''}
          </p>
          <textarea
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={`What should ${p.ownerName} do?`}
            rows={3}
            aria-label={`Question for ${p.ownerName}`}
            onKeyDown={(e) => e.stopPropagation()}
          />
          <div className="vb-row">
            <button type="button" className="vb-btn" onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button
              type="submit"
              className="vb-btn vb-primary"
              disabled={sending || (!question.trim() && !editor.getSelectedShapeIds().length)}
            >
              Send
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

;(globalThis as unknown as { kitWhiteboard: unknown }).kitWhiteboard = { mount }
