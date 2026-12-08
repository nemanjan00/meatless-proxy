/**
 * Placing a set of nodes (the `layout` op of `whiteboard.apply`): a grid, a flow (one line in order), or a graph
 * (layers by longest path from the roots, ordered within a layer by their parents' positions, so arrows mostly run one
 * way). Pure: sizes in, positions out.
 */

export type LayoutStyle = 'grid' | 'flow' | 'graph' | 'tree'
export type Direction = 'right' | 'down'

export interface LayoutNode {
  key: string
  w: number
  h: number
}

export interface LayoutOptions {
  style: LayoutStyle
  direction?: Direction
  /** Top-left of the layout. */
  x: number
  y: number
  /** Space between nodes. Default 60 (grid 40). */
  gap?: number
  /** Grid: nodes per row. Default about the square root of the count. */
  columns?: number
  edges?: { from: string; to: string }[]
}

/** Top-left positions of the nodes, by key. */
export function layoutNodes(nodes: LayoutNode[], o: LayoutOptions): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>()
  if (!nodes.length) return out
  const dir = o.direction ?? 'right'
  if (o.style === 'grid') {
    const gap = o.gap ?? 40
    const cols = Math.max(1, Math.min(nodes.length, o.columns ?? Math.ceil(Math.sqrt(nodes.length))))
    const cw = Math.max(...nodes.map((n) => n.w))
    const ch = Math.max(...nodes.map((n) => n.h))
    nodes.forEach((n, i) => {
      const c = dir === 'down' ? Math.floor(i / cols) : i % cols
      const r = dir === 'down' ? i % cols : Math.floor(i / cols)
      out.set(n.key, { x: o.x + c * (cw + gap), y: o.y + r * (ch + gap) })
    })
    return out
  }
  const gap = o.gap ?? 60
  if (o.style === 'flow') {
    let at = 0
    const cross = Math.max(...nodes.map((n) => (dir === 'right' ? n.h : n.w)))
    for (const n of nodes) {
      if (dir === 'right') out.set(n.key, { x: o.x + at, y: o.y + (cross - n.h) / 2 })
      else out.set(n.key, { x: o.x + (cross - n.w) / 2, y: o.y + at })
      at += (dir === 'right' ? n.w : n.h) + gap
    }
    return out
  }
  // graph / tree: layers by the longest path from a root.
  const keys = new Set(nodes.map((n) => n.key))
  const edges = (o.edges ?? []).filter((e) => keys.has(e.from) && keys.has(e.to) && e.from !== e.to)
  const parents = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  for (const n of nodes) {
    parents.set(n.key, [])
    children.set(n.key, [])
  }
  for (const e of edges) {
    parents.get(e.to)!.push(e.from)
    children.get(e.from)!.push(e.to)
  }
  const layer = new Map<string, number>()
  // Kahn's order; what's left on a cycle goes after everything it can reach.
  const indeg = new Map(nodes.map((n) => [n.key, parents.get(n.key)!.length]))
  const queue = nodes.filter((n) => indeg.get(n.key) === 0).map((n) => n.key)
  const order: string[] = []
  while (order.length < nodes.length) {
    if (!queue.length) {
      const stuck = nodes.find((n) => !order.includes(n.key))!
      queue.push(stuck.key)
      indeg.set(stuck.key, 0)
    }
    const k = queue.shift()!
    if (order.includes(k)) continue
    order.push(k)
    for (const c of children.get(k)!) {
      indeg.set(c, indeg.get(c)! - 1)
      if (indeg.get(c) === 0) queue.push(c)
    }
  }
  for (const k of order) {
    const ps = parents.get(k)!.filter((p) => layer.has(p))
    layer.set(k, ps.length ? Math.max(...ps.map((p) => layer.get(p)!)) + 1 : 0)
  }
  const layers: string[][] = []
  for (const k of order) {
    const l = layer.get(k)!
    if (!layers[l]) layers[l] = []
    layers[l]!.push(k)
  }
  // Order each layer by where its parents are in the layer above (one barycenter pass).
  for (let l = 1; l < layers.length; l++) {
    const above = layers[l - 1]!
    const pos = (k: string) => {
      const ps = parents
        .get(k)!
        .map((p) => above.indexOf(p))
        .filter((i) => i >= 0)
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : Number.MAX_SAFE_INTEGER
    }
    layers[l] = [...layers[l]!].sort((a, b) => pos(a) - pos(b))
  }
  const size = new Map(nodes.map((n) => [n.key, n]))
  let along = 0
  const cross = layers.map(
    (ks) => ks.reduce((n, k) => n + (dir === 'right' ? size.get(k)!.h : size.get(k)!.w), 0) + gap * (ks.length - 1),
  )
  const widest = Math.max(...cross)
  layers.forEach((ks, l) => {
    const depth = Math.max(...ks.map((k) => (dir === 'right' ? size.get(k)!.w : size.get(k)!.h)))
    let at = (widest - cross[l]!) / 2
    for (const k of ks) {
      const n = size.get(k)!
      if (dir === 'right') {
        out.set(k, { x: o.x + along + (depth - n.w) / 2, y: o.y + at })
        at += n.h + gap
      } else {
        out.set(k, { x: o.x + at, y: o.y + along + (depth - n.h) / 2 })
        at += n.w + gap
      }
    }
    along += depth + gap * 1.5
  })
  return out
}
