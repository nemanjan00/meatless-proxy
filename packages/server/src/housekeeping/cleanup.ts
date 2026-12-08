import type * as Api from '@mp/api'
import { SHARED_MEMORIES } from '@mp/api'
import { ValidationError, errorMessage, isMpError, type Json } from '@mp/core'
import type { MemoryData } from '@mp/memory'
import { MEMORY_CLEANUP, PROPOSAL_KIND, type ProposalData } from '@mp/stdlib'
import type { Actor } from '@mp/store'
import type { Proposal, ProposalHandler } from '../proposals/index.ts'
import type { Services } from '../services.ts'

/**
 * `memory.cleanup` proposals (docs/spec.md#dreaming): memory edits dreaming would not make on its own (a
 * rule that limits what the employee does, a real conflict, a low-confidence call). An admin approves them
 * (all, or the edits they keep) and they are applied as that admin, each with a correction note saying why.
 * Nothing is deleted: `archive` hides a memory from recall and can be undone from the Memory page.
 */

const OPS = new Set(['archive', 'update', 'note'])
const FINDINGS = new Set(['duplicate', 'superseded', 'conflict', 'overbroad'])
const KINDS = new Set(['fact', 'preference', 'feedback', 'decision', 'other'])
const MAX_EDITS = 200

const text = (v: unknown, field: string, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new ValidationError(`${field} must be a string`)
  const t = v.trim()
  if (t.length > max) throw new ValidationError(`${field} is too long (at most ${max} characters)`)
  return t || undefined
}

/** Checks a `memory.cleanup` payload and keeps only known fields. */
export function parseCleanupPayload(raw: unknown): Api.MemoryCleanupPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('payload must be an object')
  const r = raw as Record<string, unknown>
  const employeeId = text(r.employeeId, 'employeeId', 80)
  const runId = text(r.runId, 'runId', 80)
  if (!employeeId || !runId) throw new ValidationError('payload needs employeeId and runId')
  if (!Array.isArray(r.edits)) throw new ValidationError('edits must be a list')
  if (r.edits.length > MAX_EDITS) throw new ValidationError(`at most ${MAX_EDITS} edits`)
  const edits = r.edits.map((e, i): Api.MemoryCleanupEdit => {
    const x = (e ?? {}) as Record<string, unknown>
    const op = x.op
    if (typeof op !== 'string' || !OPS.has(op)) throw new ValidationError(`edits[${i}].op must be archive, update or note`)
    const finding = x.finding
    if (typeof finding !== 'string' || !FINDINGS.has(finding))
      throw new ValidationError(`edits[${i}].finding must be duplicate, superseded, conflict or overbroad`)
    const memoryId = text(x.memoryId, `edits[${i}].memoryId`, 80)
    if (!memoryId) throw new ValidationError(`edits[${i}].memoryId is required`)
    const reason = text(x.reason, `edits[${i}].reason`, 1000)
    if (!reason) throw new ValidationError(`edits[${i}].reason is required`)
    const out: Api.MemoryCleanupEdit = {
      op: op as Api.MemoryCleanupEdit['op'],
      memoryId,
      finding: finding as Api.MemoryCleanupEdit['finding'],
      reason,
    }
    const replacedBy = text(x.replacedBy, `edits[${i}].replacedBy`, 80)
    if (replacedBy) {
      if (replacedBy === memoryId) throw new ValidationError(`edits[${i}]: a memory cannot replace itself`)
      out.replacedBy = replacedBy
    }
    const summary = text(x.summary, `edits[${i}].summary`, 500)
    const content = text(x.content, `edits[${i}].content`, 8000)
    if (summary) out.summary = summary
    if (content) out.content = content
    if (x.kind !== undefined && x.kind !== null) {
      if (typeof x.kind !== 'string' || !KINDS.has(x.kind)) throw new ValidationError(`edits[${i}].kind is not a memory kind`)
      out.kind = x.kind as Api.MemoryCleanupEdit['kind'] & string
    }
    if (op === 'update' && !summary && !content && !out.kind)
      throw new ValidationError(`edits[${i}]: an update needs summary, content or kind`)
    if (Array.isArray(x.related)) out.related = x.related.filter((v): v is string => typeof v === 'string').slice(0, 20)
    if (x.confidence === 'high' || x.confidence === 'medium' || x.confidence === 'low') out.confidence = x.confidence
    return out
  })
  if (!edits.length) throw new ValidationError('there are no edits left to apply')
  return { employeeId, runId, edits }
}

/** A correction note as the memory's history shows it. */
const note = (actor: Actor, reason: string) => (actor.type === 'system' ? `Dreaming: ${reason}` : reason)

/** Applies one edit as `actor`. Returns why it was skipped, or null when it was applied. */
export async function applyCleanupEdit(s: Services, e: Api.MemoryCleanupEdit, actor: Actor): Promise<string | null> {
  const m = await s.memory.get(e.memoryId)
  if (!m) return 'the memory is gone'
  const at = s.clock.iso()
  const correction = { note: note(actor, e.reason), ...(actor.type === 'contact' ? { contactId: actor.id } : {}), at }
  if (e.op === 'note') return null
  if (e.op === 'archive') {
    if (m.data.archived) return 'it was already archived'
    if (e.replacedBy && !(await s.memory.get(e.replacedBy))) return `${e.replacedBy}, which would replace it, is gone`
    await s.memory.archive(
      m.id,
      { reason: e.reason, ...(e.replacedBy ? { replacedBy: e.replacedBy } : {}), by: actor.id },
      { actor, patch: { correction } as Partial<MemoryData> },
    )
    return null
  }
  const patch: Partial<MemoryData> = { correction, verified: at } as Partial<MemoryData>
  if (e.summary) patch.summary = e.summary
  if (e.content) patch.content = e.content
  if (e.kind) patch.kind = e.kind
  try {
    await s.memory.update(m.id, patch, { actor })
  } catch (err) {
    // Another memory already says this: nothing to rewrite.
    if (isMpError(err, 'conflict')) return `another memory already says this (${errorMessage(err)})`
    throw err
  }
  return null
}

/** The `memory.cleanup` handler. */
export function memoryCleanupHandler(s: Services): ProposalHandler {
  return {
    async check(payload, p) {
      const c = parseCleanupPayload(payload)
      const original = p.data.payload as unknown as Api.MemoryCleanupPayload
      if (c.employeeId !== original.employeeId) throw new ValidationError('a cleanup applies to the employee it was drafted for')
      for (const e of c.edits) {
        const m = await s.memory.get(e.memoryId)
        if (m && (m.data.employeeId ?? SHARED_MEMORIES) !== c.employeeId)
          throw new ValidationError(
            c.employeeId === SHARED_MEMORIES
              ? `${e.memoryId} is not a shared memory`
              : `${e.memoryId} is not one of this employee's memories`,
          )
      }
      return c as unknown as Record<string, Json>
    },
    async apply(p, actor, save) {
      const c = p.data.payload as unknown as Api.MemoryCleanupPayload
      const prev = (p.data.result ?? {}) as { done?: number; applied?: string[]; skipped?: { memoryId: string; why: string }[] }
      const applied = [...(prev.applied ?? [])]
      const skipped = [...(prev.skipped ?? [])]
      for (let i = prev.done ?? 0; i < c.edits.length; i++) {
        const e = c.edits[i]!
        const why = await applyCleanupEdit(s, e, actor)
        if (why) skipped.push({ memoryId: e.memoryId, why })
        else if (e.op !== 'note') applied.push(e.memoryId)
        await save({ done: i + 1, applied, skipped } as unknown as Record<string, Json>)
      }
      return { done: c.edits.length, applied, skipped } as unknown as Record<string, Json>
    },
    async done(p) {
      const r = (p.data.result ?? {}) as { applied?: string[]; skipped?: unknown[] }
      const n = r.applied?.length ?? 0
      const k = r.skipped?.length ?? 0
      return `${n} memory edit${n === 1 ? '' : 's'} applied${k ? `, ${k} skipped` : ''}.`
    },
  }
}

/** The cleanup as the review page shows it: the edits and each memory as it is now. */
export async function cleanupView(s: Services, payload: unknown): Promise<Api.MemoryCleanupView> {
  const c = payload as Api.MemoryCleanupPayload
  const edits = Array.isArray(c?.edits) ? c.edits : []
  const ids = new Set<string>()
  for (const e of edits) for (const id of [e.memoryId, e.replacedBy, ...(e.related ?? [])]) if (id) ids.add(id)
  const memories: Api.MemoryCleanupView['memories'] = {}
  for (const id of ids) {
    const m = await s.memory.get(id)
    memories[id] = m
      ? {
          summary: m.data.summary,
          ...(m.data.content ? { content: m.data.content } : {}),
          kind: m.data.kind,
          archived: !!m.data.archived,
          updatedAt: m.updatedAt,
        }
      : null
  }
  return { edits, memories }
}

/**
 * A proposal the harness drafts about an employee (dreaming, the review): pending for an admin, with no
 * session behind it. The requester is the employee's own contact (shared memories: `shared_memories`, which no
 * person is, so only admins see it); nobody is told the decision as an event.
 */
export async function draftSystemProposal(
  s: Services,
  input: {
    system: 'dreaming' | 'housekeeping'
    /** The employee it is about (or `shared_memories`), and the contact it is requested as. */
    owner: { id: string; contactId: string }
    type: string
    title: string
    summary: string
    payload: Record<string, Json>
    target?: { kind: string; id: string }
    /** Makes it once only: a second draft with the same key returns the first. */
    key: string
  },
): Promise<Proposal> {
  const existing = await s.records.getByKey<ProposalData>(PROPOSAL_KIND, input.key)
  if (existing) return existing
  try {
    return await create()
  } catch (err) {
    const again = isMpError(err, 'conflict') ? await s.records.getByKey<ProposalData>(PROPOSAL_KIND, input.key) : null
    if (again) return again
    throw err
  }

  function create() {
    return s.records.create<ProposalData>(
      PROPOSAL_KIND,
      {
        type: input.type,
        state: 'pending',
        title: input.title,
        summary: input.summary,
        payload: input.payload,
        held: [],
        ...(input.target ? { target: input.target } : {}),
        proposedBy: { employeeId: input.owner.id, sessionId: '', system: input.system },
        requesterId: input.owner.contactId,
        requesterAccess: 'admin',
      },
      { actor: { type: 'system', id: input.system }, key: input.key },
    )
  }
}

export { MEMORY_CLEANUP }
