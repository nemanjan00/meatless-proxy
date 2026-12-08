import { ManualClock, createEventBus } from '@mp/core'
import { createFiles, memoryStorage } from '@mp/files'
import { createRecords, type Records } from '@mp/records'
import { memoryStore } from '@mp/store'
import { beforeEach, describe, expect, it } from 'vitest'
import { BoardSync, diffRecord, type Rec } from '../src/bundles/board-sync.ts'
import {
  ARTIFACT_RUNTIME_TOPIC,
  type Artifact,
  type Artifacts,
  BOARD_TOPIC,
  type BoardAck,
  type BoardEvent,
  type BoardOpen,
  type BoardPull,
  type BoardRecord,
  type RuntimeCaller,
  type RuntimeChange,
  applyOps,
  createArtifacts,
  initialBoardRecords,
  layoutNodes,
  mayEditBoard,
  validateBoardRecord,
  viewBoard,
} from '../src/index.ts'

const empty = () => new Map(initialBoardRecords().map((r) => [r.id, r]))
const withOps = (ops: unknown[], base = empty()) => {
  const r = applyOps(base, ops)
  const m = new Map(base)
  for (const p of r.put) m.set(p.id, p)
  for (const id of r.remove) m.delete(id)
  return { map: m, res: r }
}
const err = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (e) {
    return e as { code: string; message: string }
  }
  throw new Error('expected an error')
}

describe('whiteboard ops (pure: op → shape changes)', () => {
  it('creates notes, text, shapes and frames as valid tldraw records, placed where asked', () => {
    const { map, res } = withOps([
      { op: 'create', type: 'note', id: 'idea', text: 'Ship it', x: 100, y: 50, color: 'green' },
      { op: 'create', type: 'geo', id: 'box', geo: 'ellipse', text: 'Users', x: 400, y: 50, w: 200, h: 120, fill: 'semi' },
      { op: 'create', type: 'text', id: 't', text: 'Title', x: 0, y: -100, size: 'xl' },
      { op: 'create', type: 'frame', id: 'f', name: 'Sprint', x: -50, y: 300, w: 500, h: 300 },
    ])
    expect(res.created).toEqual(['idea', 'box', 't', 'f'])
    for (const r of res.put) expect(() => validateBoardRecord(r)).not.toThrow()
    const note = map.get('shape:idea') as BoardRecord & { props: any; x: number }
    expect(note.x).toBe(100)
    expect(note.props.color).toBe('green')
    const v = viewBoard(map)
    expect(v.shapes.find((s) => s.id === 'box')).toMatchObject({
      type: 'geo',
      geo: 'ellipse',
      text: 'Users',
      w: 200,
      h: 120,
      fill: 'semi',
    })
    expect(v.frames).toEqual([{ id: 'f', name: 'Sprint', children: [] }])
  })

  it('connects shapes with arrows bound at both ends, and reads them back as connections', () => {
    const { map } = withOps([
      { op: 'create', type: 'note', id: 'a', text: 'A', x: 0, y: 0 },
      { op: 'create', type: 'note', id: 'b', text: 'B', x: 400, y: 0 },
      { op: 'connect', from: 'a', to: 'b', text: 'then', id: 'ab' },
    ])
    const bindings = [...map.values()].filter((r) => r.typeName === 'binding')
    expect(bindings).toHaveLength(2)
    expect(viewBoard(map).arrows).toEqual([{ id: 'ab', from: 'a', to: 'b', text: 'then' }])
  })

  it('moves, resizes, restyles and edits text', () => {
    const { map: m1 } = withOps([{ op: 'create', type: 'geo', id: 'g', x: 0, y: 0 }])
    const { map } = withOps(
      [
        { op: 'move', id: 'g', x: 300, y: 200 },
        { op: 'resize', id: 'g', w: 50, h: 60 },
        { op: 'update', id: 'g', color: 'red', text: 'Hello', geo: 'diamond' },
        { op: 'move', ids: ['g'], dx: 10, dy: -20 },
      ],
      m1,
    )
    expect(viewBoard(map).shapes[0]).toMatchObject({
      id: 'g',
      x: 310,
      y: 180,
      w: 50,
      h: 60,
      color: 'red',
      text: 'Hello',
      geo: 'diamond',
    })
  })

  it('frames and groups keep shapes where they are on the page; ungroup puts them back', () => {
    const { map: m1 } = withOps([
      { op: 'create', type: 'note', id: 'a', x: 100, y: 100 },
      { op: 'create', type: 'note', id: 'b', x: 400, y: 100 },
    ])
    const { map: framed } = withOps([{ op: 'frame', ids: ['a', 'b'], name: 'Ideas', frameId: 'fr' }], m1)
    const v = viewBoard(framed)
    expect(v.frames[0]).toMatchObject({ id: 'fr', name: 'Ideas' })
    expect(v.frames[0]!.children.sort()).toEqual(['a', 'b'])
    expect(v.shapes.find((s) => s.id === 'a')).toMatchObject({ x: 100, y: 100, parent: 'fr' })
    // A child's x is relative to the frame now.
    expect((framed.get('shape:a') as any).x).toBe(40)
    const { map: grouped } = withOps([{ op: 'group', ids: ['a', 'b'], id: 'g' }], m1)
    expect(viewBoard(grouped).groups[0]!.children.sort()).toEqual(['a', 'b'])
    const { map: back } = withOps([{ op: 'ungroup', id: 'g' }], grouped)
    expect(back.has('shape:g')).toBe(false)
    expect(viewBoard(back).shapes.find((s) => s.id === 'b')).toMatchObject({ x: 400, y: 100 })
    expect(viewBoard(back).shapes.find((s) => s.id === 'b')!.parent).toBeUndefined()
  })

  it('deleting a shape removes what is in it and the arrow ends bound to it', () => {
    const { map: m1 } = withOps([
      { op: 'create', type: 'frame', id: 'f', x: 0, y: 0, w: 600, h: 400 },
      { op: 'create', type: 'note', id: 'a', x: 50, y: 50, parent: 'f' },
      { op: 'create', type: 'note', id: 'b', x: 900, y: 0 },
      { op: 'connect', from: 'a', to: 'b', id: 'ab' },
    ])
    const { res } = withOps([{ op: 'delete', ids: ['f'] }], m1)
    expect(res.remove.sort()).toEqual(['binding:ab_s', 'shape:a', 'shape:f'])
  })

  it('lays out nodes as a flow (with arrows), a grid and a graph, inside a frame', () => {
    const { map, res } = withOps([
      { op: 'layout', style: 'flow', nodes: ['Plan', 'Build', 'Ship'], x: 0, y: 0, frame: 'Process' },
    ])
    const v = viewBoard(map)
    const notes = v.shapes.filter((s) => s.type === 'note')
    expect(notes.map((n) => n.text)).toEqual(['Plan', 'Build', 'Ship'])
    expect(notes[0]!.x).toBeLessThan(notes[1]!.x)
    expect(notes[1]!.x).toBeLessThan(notes[2]!.x)
    expect(v.arrows).toHaveLength(2)
    expect(v.frames[0]!.name).toBe('Process')
    expect(res.summary[0]).toMatch(/laid out 3 nodes as a flow with 2 arrows/)
    const g = layoutNodes(
      ['a', 'b', 'c', 'd'].map((k) => ({ key: k, w: 100, h: 100 })),
      {
        style: 'graph',
        x: 0,
        y: 0,
        edges: [
          { from: 'a', to: 'b' },
          { from: 'a', to: 'c' },
          { from: 'b', to: 'd' },
          { from: 'd', to: 'a' },
        ],
      },
    )
    expect(g.get('a')!.x).toBeLessThan(g.get('b')!.x)
    expect(g.get('b')!.x).toBeLessThan(g.get('d')!.x)
    const grid = layoutNodes(
      ['a', 'b', 'c', 'd'].map((k) => ({ key: k, w: 100, h: 50 })),
      { style: 'grid', x: 0, y: 0, gap: 10 },
    )
    expect([...grid.values()]).toEqual([
      { x: 0, y: 0 },
      { x: 110, y: 0 },
      { x: 0, y: 60 },
      { x: 110, y: 60 },
    ])
  })

  it('says which op is wrong and why', () => {
    expect(() =>
      applyOps(empty(), [
        { op: 'create', type: 'note' },
        { op: 'move', id: 'nope', x: 1, y: 1 },
      ]),
    ).toThrow(/ops\[1\] \(move\): no shape nope/)
    expect(() => applyOps(empty(), [{ op: 'create', type: 'geo', color: 'teal' }])).toThrow(/color is one of/)
    expect(() => applyOps(empty(), [{ op: 'explode' }])).toThrow(/op is one of/)
    expect(() => applyOps(empty(), [])).toThrow(/list of operations/)
    expect(() =>
      applyOps(empty(), [
        { op: 'create', type: 'note', id: 'x' },
        { op: 'create', type: 'note', id: 'x' },
      ]),
    ).toThrow(/already on the board/)
  })
})

describe('the board hub', () => {
  let records: Records
  let arts: Artifacts
  let emp: string
  let changes: RuntimeChange[]
  let events: BoardEvent[]
  const clock = new ManualClock()
  const ana: RuntimeCaller = { kind: 'contact', id: 'con_ana', name: 'Ana' }
  const bo: RuntimeCaller = { kind: 'contact', id: 'con_bo', name: 'Bo' }
  const anon: RuntimeCaller = { kind: 'public', id: 'pub_x' }

  const publish = async (content: unknown = [], options?: Record<string, unknown>) =>
    (await arts.publish({ employeeId: emp, title: 'Board', type: 'whiteboard', content, ...(options ? { options } : {}) }))
      .artifact
  const call = <T>(a: Artifact, who: RuntimeCaller, op: string, args: Record<string, unknown> = {}) =>
    arts.runtime.call(a, who, { op, args } as never) as Promise<T>
  const note = (id: string, text: string, x = 0) => applyOps(empty(), [{ op: 'create', type: 'note', id, text, x, y: 0 }]).put[0]!

  beforeEach(async () => {
    records = createRecords({ store: memoryStore() })
    records.kinds.define({ kind: 'employee', prefix: 'emp', core: [{ name: 'contactId', type: 'ref' }] })
    emp = (await records.create('employee', { contactId: 'con_emp' })).id
    const storage = memoryStorage()
    const bus = createEventBus()
    changes = []
    events = []
    bus.subscribe<RuntimeChange>(ARTIFACT_RUNTIME_TOPIC, (m) => void changes.push(m.payload))
    bus.subscribe<BoardEvent>(BOARD_TOPIC, (m) => void events.push(m.payload))
    arts = createArtifacts({
      records,
      storage,
      files: createFiles({ records, storage }),
      clock,
      bus,
      boardOwner: async () => ({ name: 'Iris', handles: ['iris'] }),
    })
  })

  it('publishes a board that starts from ops (checked at publishing) and opens with them', async () => {
    await expect(publish([{ op: 'move', id: 'x', x: 0, y: 0 }])).rejects.toThrow(/no shape x/)
    const a = await publish({ ops: [{ op: 'create', type: 'note', id: 'hi', text: 'Hello' }] })
    expect(a.data.kind).toBe('whiteboard')
    expect(a.data.capabilities).toEqual({ viewer: {}, board: {} })
    const o = await call<BoardOpen>(a, ana, 'board.open')
    expect(o.editable).toBe(true)
    expect(o.owner).toMatchObject({ name: 'Iris', handles: ['iris'] })
    expect(o.put.map((r) => r.id)).toContain('shape:hi')
    expect(o.me).toMatchObject({ id: 'con_ana', name: 'Ana' })
  })

  it('merges two editors changing different fields of one shape; the same field: the later one wins', async () => {
    const a = await publish([{ op: 'create', type: 'geo', id: 'g', x: 0, y: 0 }])
    await call(a, ana, 'board.open')
    const ackA = await call<BoardAck>(a, ana, 'board.push', { session: 'sa', patch: [{ id: 'shape:g', set: { x: 120 } }] })
    const ackB = await call<BoardAck>(a, bo, 'board.push', {
      session: 'sb',
      patch: [{ id: 'shape:g', set: { 'props.color': 'red' } }],
    })
    expect(ackB.clock).toBe(ackA.clock + 1)
    // Bo's answer carries the shape with both changes: Ana's move and his color.
    expect(ackB.put[0]).toMatchObject({ id: 'shape:g', x: 120, props: { color: 'red' } })
    await call(a, ana, 'board.push', { session: 'sa', patch: [{ id: 'shape:g', set: { 'props.color': 'blue' } }] })
    await call(a, bo, 'board.push', { session: 'sb', patch: [{ id: 'shape:g', set: { 'props.color': 'green' } }] })
    const v = await arts.board.read(a)
    expect(v.shapes[0]).toMatchObject({ id: 'g', x: 120, color: 'green' })
  })

  it('a removal wins over a concurrent edit, and a bad record is answered with the board’s own', async () => {
    const a = await publish([{ op: 'create', type: 'note', id: 'n', text: 'x' }])
    await call(a, ana, 'board.push', { session: 'sa', remove: ['shape:n'] })
    const ack = await call<BoardAck>(a, bo, 'board.push', { session: 'sb', patch: [{ id: 'shape:n', set: { x: 5 } }] })
    expect(ack.remove).toContain('shape:n')
    expect((await arts.board.read(a)).shapes).toHaveLength(0)
    const good = note('m', 'ok')
    await call(a, ana, 'board.push', { session: 'sa', put: [good] })
    const bad = await call<BoardAck>(a, bo, 'board.push', {
      session: 'sb',
      put: [
        { ...good, props: { ...(good as any).props, color: 'teal' } },
        { id: 'camera:x', typeName: 'camera' },
      ],
    })
    expect(bad.rejected.map((r) => r.id)).toEqual(['shape:m', 'camera:x'])
    expect(bad.put).toEqual([expect.objectContaining({ id: 'shape:m', props: expect.objectContaining({ color: 'yellow' }) })])
  })

  it('pulls what changed since a clock, reloads from another epoch, and wakes a waiting pull', async () => {
    const a = await publish()
    const o = await call<BoardOpen>(a, ana, 'board.open')
    const waiting = call<BoardPull>(a, bo, 'board.pull', { since: o.clock, epoch: o.epoch, wait: 5000 })
    await call(a, ana, 'board.push', { session: 'sa', put: [note('w', 'wake')] })
    const got = await waiting
    expect(got.reset).toBeUndefined()
    expect(got.put.map((r) => r.id)).toEqual(['shape:w'])
    await call(a, ana, 'board.push', { session: 'sa', remove: ['shape:w'] })
    const p = await call<BoardPull>(a, bo, 'board.pull', { since: got.clock, epoch: o.epoch })
    expect(p).toMatchObject({ put: [], remove: ['shape:w'] })
    const r = await call<BoardPull>(a, bo, 'board.pull', { since: 1, epoch: 'other' })
    expect(r.reset).toBe(true)
    expect(events.map((e) => e.clock)).toEqual([1, 2])
    expect(events[0]).toMatchObject({ prev: 0, session: 'sa', by: { kind: 'contact', id: 'con_ana' } })
  })

  it('editors and viewers: shared people edit, managers-only boards and public links only look', async () => {
    const open = await publish()
    expect(mayEditBoard(open, ana)).toBe(true)
    expect(mayEditBoard(open, anon)).toBe(false)
    expect((await err(call(open, anon, 'board.push', { session: 'x', put: [note('p', 'p')] }))).code).toBe('denied')
    expect((await call<BoardOpen>(open, anon, 'board.open')).editable).toBe(false)
    const managed = await publish([], { editors: 'managers' })
    expect(managed.data.capabilities?.board).toEqual({ editors: 'managers' })
    expect((await err(call(managed, ana, 'board.push', { session: 'x', put: [note('p', 'p')] }))).code).toBe('denied')
    const mgr: RuntimeCaller = { kind: 'contact', id: 'con_req', name: 'Req', manager: true }
    await call(managed, mgr, 'board.push', { session: 'x', put: [note('p', 'p')] })
    await arts.board.apply(managed, { id: emp, name: 'Iris' }, [{ op: 'create', type: 'note', text: 'mine' }])
    expect((await arts.board.read(managed)).shapes).toHaveLength(2)
    // Not a whiteboard: no board.
    const page = (await arts.publish({ employeeId: emp, title: 'P', html: '<p>x</p>' })).artifact
    expect((await err(call(page, ana, 'board.open'))).message).toMatch(/for whiteboards/)
  })

  it('a note that @mentions the employee, and Ask with a selection, wake the session that owns the board', async () => {
    const a = await publish([{ op: 'create', type: 'note', id: 'q', text: 'what next?' }])
    await call(a, ana, 'board.push', {
      session: 'sa',
      patch: [{ id: 'shape:q', set: { 'props.richText': richOf('what next? @Iris') } }],
    })
    await new Promise((r) => setTimeout(r, 10))
    const asks = changes.filter((c) => c.type === 'whiteboard.ask')
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ notify: true, by: { id: 'con_ana' }, payload: { mention: true, text: 'what next? @Iris' } })
    expect((asks[0]!.payload as any).shapes[0]).toMatchObject({ id: 'q', type: 'note' })
    // Editing it again (the mention was there) doesn't ask again; the employee's own notes never do.
    await call(a, ana, 'board.push', { session: 'sa', patch: [{ id: 'shape:q', set: { x: 9 } }] })
    await arts.board.apply(a, { id: emp }, [{ op: 'create', type: 'note', text: 'hi @iris' }])
    await new Promise((r) => setTimeout(r, 10))
    expect(changes.filter((c) => c.type === 'whiteboard.ask')).toHaveLength(1)
    await call(a, bo, 'board.ask', { text: 'Can you group these?', selection: ['q'] })
    const ask = changes.filter((c) => c.type === 'whiteboard.ask')[1]!
    expect(ask).toMatchObject({ by: { id: 'con_bo' }, payload: { mention: false, text: 'Can you group these?' } })
    expect((await err(call(a, anon, 'board.ask', { text: 'hi' }))).code).toBe('denied')
  })

  it('the employee edits as itself, its cursor shows, and its change can be undone (skipping what changed since)', async () => {
    const a = await publish()
    const r = await arts.board.apply(a, { id: emp, name: 'Iris' }, [
      { op: 'create', type: 'note', id: 'a', text: 'A', x: 0, y: 0 },
      { op: 'create', type: 'note', id: 'b', text: 'B', x: 300, y: 0 },
    ])
    expect(r.created).toEqual(['a', 'b'])
    const last = events.at(-1)!
    expect(last.by).toMatchObject({ kind: 'employee', id: emp })
    expect(last.change?.summary).toMatch(/Iris: added a note “A”; added a note “B”/)
    const o = await call<BoardOpen>(a, ana, 'board.open')
    expect(o.presence).toEqual([expect.objectContaining({ kind: 'employee', name: 'Iris', selection: ['shape:a', 'shape:b'] })])
    expect(o.changes.map((c) => c.id)).toContain(r.change)
    // Ana moves b; undoing Iris's change removes a but leaves b, which changed since.
    await call(a, ana, 'board.push', { session: 'sa', patch: [{ id: 'shape:b', set: { x: 500 } }] })
    const u = await call<{ restored: number; skipped: number }>(a, ana, 'board.undo', { change: r.change })
    expect(u).toMatchObject({ restored: 1, skipped: 1 })
    expect((await arts.board.read(a)).shapes.map((s) => s.id)).toEqual(['b'])
    expect((await err(call(a, ana, 'board.undo', { change: r.change }))).message).toMatch(/undone already/)
  })

  it('persists the board as records with history, and loads it again', async () => {
    const a = await publish([{ op: 'create', type: 'note', id: 'keep', text: 'kept' }])
    await call(a, ana, 'board.push', { session: 'sa', patch: [{ id: 'shape:keep', set: { x: 42 } }] })
    await arts.board.flush()
    const stored = await records.getByKey<any>('artifact_board_record', `${a.id}|shape:keep`)
    expect(stored?.data.record.x).toBe(42)
    expect((await records.revisions('artifact_board_record', stored!.id)).length).toBeGreaterThanOrEqual(2)
    await arts.board.unload()
    const v = await arts.board.read(a)
    expect(v.shapes[0]).toMatchObject({ id: 'keep', x: 42, text: 'kept' })
    await arts.delete(a.id)
    expect(await records.getByKey('artifact_board_record', `${a.id}|shape:keep`)).toBeNull()
  })
})

function richOf(text: string) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
}

describe('two pages editing one board (the page sync against the hub)', () => {
  let arts: Artifacts
  let a: Artifact
  const ana: RuntimeCaller = { kind: 'contact', id: 'con_ana', name: 'Ana' }
  const bo: RuntimeCaller = { kind: 'contact', id: 'con_bo', name: 'Bo' }
  interface Page {
    store: Map<string, Rec>
    sync: BoardSync
    open(): Promise<void>
    add(rec: Rec): void
    edit(id: string, change: (r: any) => void): void
    get(id: string): any
  }
  const pages: Page[] = []

  /** A page: its store (a map), its sync, and edits made the way tldraw reports them. */
  function page(session: string, who: RuntimeCaller): Page {
    const store = new Map<string, Rec>()
    const call = <T>(op: string, args: Record<string, unknown>) => arts.runtime.call(a, who, { op, args } as never) as Promise<T>
    const sync = new BoardSync({
      session,
      push: (args) => call('board.push', args as unknown as Record<string, unknown>),
      pull: (since, epoch) => call('board.pull', { since, epoch }),
      apply: (put, remove, reset) => {
        if (reset) for (const id of [...store.keys()]) if (!put.some((r) => r.id === id) && !sync.busy(id)) store.delete(id)
        for (const id of remove) store.delete(id)
        for (const r of put) store.set(r.id, r)
      },
      setTimer: () => 0, // flushed by the test
    })
    const p: Page = {
      store,
      sync,
      async open() {
        const o = await call<{ epoch: string; clock: number; put: Rec[] }>('board.open', { session })
        for (const r of o.put) store.set(r.id, r)
        sync.load(o)
      },
      add(rec: Rec) {
        store.set(rec.id, rec)
        sync.local({ added: [rec] })
      },
      edit(id: string, change: (r: any) => void) {
        const before = store.get(id)!
        const after = structuredClone(before)
        change(after)
        store.set(id, after)
        sync.local({ updated: [[before, after]] })
      },
      get: (id: string) => store.get(id) as any,
    }
    pages.push(p)
    return p
  }

  beforeEach(async () => {
    const records = createRecords({ store: memoryStore() })
    const storage = memoryStorage()
    const bus = createEventBus()
    arts = createArtifacts({ records, storage, files: createFiles({ records, storage }), bus })
    a = (
      await arts.publish({
        employeeId: 'emp_1',
        title: 'Board',
        type: 'whiteboard',
        content: [{ op: 'create', type: 'geo', id: 'g', x: 0, y: 0 }],
      })
    ).artifact
    pages.length = 0
    // The live channel: every change goes to every page.
    bus.subscribe<BoardEvent>(BOARD_TOPIC, (m) => {
      for (const p of pages) p.sync.remote(m.payload as never)
    })
  })

  it('a note one adds shows on the other; different fields changed at once both stay', async () => {
    const A = page('sa', ana)
    const B = page('sb', bo)
    await A.open()
    await B.open()
    const n = applyOps(empty(), [{ op: 'create', type: 'note', id: 'n', text: 'hi', x: 10, y: 10 }]).put[0]!
    A.add(n as Rec)
    await A.sync.flush()
    expect(B.get('shape:n')?.props.richText).toEqual(richOf('hi'))
    // At once: Ana moves it, Bo recolors it; both pushes race.
    A.edit('shape:n', (r) => {
      r.x = 300
    })
    B.edit('shape:n', (r) => {
      r.props.color = 'violet'
    })
    await Promise.all([A.sync.flush(), B.sync.flush()])
    for (const p of [A, B]) expect(p.get('shape:n')).toMatchObject({ x: 300, props: { color: 'violet' } })
  })

  it('the same field changed at once: both pages end with the one the board kept', async () => {
    const A = page('sa', ana)
    const B = page('sb', bo)
    await A.open()
    await B.open()
    A.edit('shape:g', (r) => {
      r.props.color = 'red'
    })
    B.edit('shape:g', (r) => {
      r.props.color = 'blue'
    })
    await Promise.all([A.sync.flush(), B.sync.flush()])
    const kept = (await arts.board.read(a)).shapes.find((s) => s.id === 'g')!.color
    expect(['red', 'blue']).toContain(kept)
    expect(A.get('shape:g').props.color).toBe(kept)
    expect(B.get('shape:g').props.color).toBe(kept)
  })

  it('a change of mine not sent yet is not overwritten by someone else’s; a removal wins over an edit', async () => {
    const A = page('sa', ana)
    const B = page('sb', bo)
    await A.open()
    await B.open()
    B.edit('shape:g', (r) => {
      r.props.dash = 'dashed'
    })
    // Ana's change arrives while Bo's is queued: Bo's own stays on his page until the board answers.
    A.edit('shape:g', (r) => {
      r.props.fill = 'solid'
    })
    await A.sync.flush()
    expect(B.get('shape:g').props).toMatchObject({ dash: 'dashed', fill: 'none' })
    await B.sync.flush()
    for (const p of [A, B]) expect(p.get('shape:g').props).toMatchObject({ dash: 'dashed', fill: 'solid' })
    // Ana deletes it while Bo edits it: gone on both.
    A.store.delete('shape:g')
    A.sync.local({ removed: [B.get('shape:g')] })
    B.edit('shape:g', (r) => {
      r.x = 99
    })
    await A.sync.flush()
    await B.sync.flush()
    expect(A.store.has('shape:g')).toBe(false)
    expect(B.store.has('shape:g')).toBe(false)
  })

  it('a page that missed changes catches up from the board; diffs are field by field', async () => {
    const A = page('sa', ana)
    await A.open()
    // Changes made while A wasn't listening (straight to the hub, as the employee).
    await arts.board.apply(a, { id: 'emp_1', name: 'Iris' }, [{ op: 'create', type: 'note', id: 'late', text: 'late' }])
    await arts.board.apply(a, { id: 'emp_1', name: 'Iris' }, [{ op: 'move', id: 'late', x: 5, y: 5 }])
    pages.length = 0
    await A.sync.catchUp(false)
    expect(A.get('shape:late')).toMatchObject({ x: 5, y: 5 })
    expect(
      diffRecord(
        { id: 'a', typeName: 'shape', x: 1, props: { c: 1, d: 2 } },
        { id: 'a', typeName: 'shape', x: 2, props: { c: 1, d: 3 } },
      ),
    ).toEqual({
      x: 2,
      'props.d': 3,
    })
  })
})
