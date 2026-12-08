import { ValidationError } from '@mp/core'
import { applyOps } from '../whiteboard/ops.ts'
import { initialRecords } from '../whiteboard/tl.ts'
import { shell } from './page.ts'
import { escapeHtml } from './text.ts'
import { isObj, type PreparedTemplate, type RenderContext, type TemplateInput } from './types.ts'

/**
 * The `whiteboard` type (docs/spec.md#whiteboards): a tldraw board people and the employee edit together, live. The
 * employee may start it with ops (the same as `whiteboard.apply`); the board itself lives in the artifact's storage,
 * not in its versions, so publishing again changes the page, never the board.
 */

export interface BoardSpec {
  ops: unknown[]
  editors?: 'everyone' | 'managers'
}

/** The board's starting ops and who may change it, from `content` (ops, `{ ops }`, or nothing) and `options`. */
export function normalizeBoard(input: TemplateInput): BoardSpec {
  let c = input.content
  if (typeof c === 'string') {
    const t = c.trim()
    if (!t) c = []
    else
      try {
        c = JSON.parse(t)
      } catch (e) {
        throw new ValidationError(`a whiteboard's content is JSON: ops, or { ops }: ${(e as Error).message}`)
      }
  }
  if (c === undefined || c === null) c = []
  const ops = Array.isArray(c) ? c : isObj(c) ? (c.ops ?? []) : null
  if (!Array.isArray(ops))
    throw new ValidationError('a whiteboard starts empty, or from ops: [{ op: "create", … }] (whiteboard.apply’s)')
  if (ops.length) applyOps(new Map(initialRecords().map((r) => [r.id, r])), ops) // throws what to fix
  const editors = input.options?.editors ?? (isObj(c) ? c.editors : undefined)
  if (editors !== undefined && editors !== 'everyone' && editors !== 'managers')
    throw new ValidationError('options.editors is everyone (default) or managers')
  return { ops, ...(editors === 'managers' ? { editors: 'managers' as const } : {}) }
}

export function prepareWhiteboard(input: TemplateInput): PreparedTemplate {
  const spec = normalizeBoard(input)
  return {
    kind: 'whiteboard',
    entry: 'board.json',
    files: [{ path: 'board.json', bytes: new TextEncoder().encode(JSON.stringify(spec)) }],
    // Cursors carry names: the board needs to know who is looking.
    capabilities: { viewer: {}, board: spec.editors ? { editors: spec.editors } : {} },
  }
}

/** The board's page: the kit loads the board (tldraw, `_kit/whiteboard.js`) into it. */
export function renderWhiteboard(_source: string, ctx: RenderContext): string {
  const body = `<main class="kit-board" data-kit-board aria-label="${escapeHtml(ctx.title)}">
<div class="kit-board-loading" role="status"><div class="kit-spinner" aria-hidden="true"></div><p>Loading the board…</p></div>
</main>`
  return shell({
    title: ctx.title,
    kitBase: ctx.kitBase,
    kind: 'whiteboard',
    body,
    data: { title: ctx.title, ...(ctx.boardLicenseKey ? { licenseKey: ctx.boardLicenseKey } : {}) },
    capabilities: ctx.capabilities ?? { viewer: {}, board: {} },
    bodyClass: 'kit-board-body',
    description: ctx.description,
  })
}
