import type * as Api from '@mp/api'
import { DREAMING_APPLY_MODES } from '@mp/api'
import type { Json, KindSchema } from '@mp/core'
import type { Actor, StoredRecord } from '@mp/store'

/**
 * Housekeeping runs (docs/spec.md#housekeeping): one `housekeeping_run` record per employee, type and
 * slot. The record key is `<type>:<employeeId>:<slot>`, so a slot runs once across restarts, racing
 * ticks and instances: whoever creates the record owns it. A run saves its progress after every batch
 * (`cursor`, `applied`, `proposalIds`, `stats`), so a run whose worker died is picked up where it
 * stopped once its claim is stale.
 */

export const HOUSEKEEPING_RUN_KIND = 'housekeeping_run'

/** The actors dreaming and the review write as (revisions, memory history). */
export const DREAMING_ACTOR: Actor = { type: 'system', id: 'dreaming' }
export const REVIEW_ACTOR: Actor = { type: 'system', id: 'housekeeping' }

export interface HousekeepingRunData extends Record<string, unknown> {
  type: Api.HousekeepingType
  /** The employee, or `shared_memories` for the shared memories' dreaming run. */
  employeeId: string
  trigger: 'schedule' | 'manual'
  slot: string
  state: Api.HousekeepingRunState
  requestedBy?: string
  startedAt?: string
  /** When the worker working on it last claimed it or saved progress. */
  claimedAt?: string
  finishedAt?: string
  stats: Api.HousekeepingRun['stats']
  /** Dreaming: the batches done so far (their index), and the batches it planned. */
  cursor?: { done: number; batches: string[][] }
  applied: Omit<Api.HousekeepingAction, 'archived'>[]
  /** Dreaming: what it was allowed to change on its own. */
  apply?: Api.DreamingApply
  proposalIds: string[]
  /** Dreaming: edits found so far that need an admin (the run's `memory.cleanup` proposal at the end). */
  edits?: Json
  report?: Api.ReviewReport
  note?: string
  error?: string
}

export type HousekeepingRunRecord = StoredRecord<HousekeepingRunData>

export const housekeepingRunSchema: KindSchema = {
  kind: HOUSEKEEPING_RUN_KIND,
  prefix: 'hkr',
  description:
    'One dreaming (memory maintenance) or review run for an employee (or the shared memories). The key (type, employee, slot) makes it once only.',
  core: [
    { name: 'type', type: 'enum', values: ['dreaming', 'review'], required: true },
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'trigger', type: 'enum', values: ['schedule', 'manual'], required: true },
    { name: 'slot', type: 'string', required: true },
    { name: 'state', type: 'enum', values: ['queued', 'running', 'done', 'failed'], required: true },
    { name: 'requestedBy', type: 'ref', ref: 'contact' },
    { name: 'startedAt', type: 'timestamp' },
    { name: 'claimedAt', type: 'timestamp' },
    { name: 'finishedAt', type: 'timestamp' },
    { name: 'stats', type: 'json', required: true },
    { name: 'cursor', type: 'json' },
    { name: 'applied', type: 'json', required: true },
    { name: 'apply', type: 'enum', values: [...DREAMING_APPLY_MODES] },
    { name: 'proposalIds', type: 'json', required: true },
    { name: 'edits', type: 'json' },
    { name: 'report', type: 'json' },
    { name: 'note', type: 'text' },
    { name: 'error', type: 'text' },
  ],
}

export const runKey = (type: Api.HousekeepingType, employeeId: string, slot: string) => `${type}:${employeeId}:${slot}`

export const emptyStats = (): Api.HousekeepingRun['stats'] => ({
  memories: 0,
  batches: 0,
  modelCalls: 0,
  tokens: 0,
  capped: false,
})

/** A run as the API shows it; `archivedOf` says whether each applied memory is still archived. */
export function runView(r: HousekeepingRunRecord, archivedOf: (memoryId: string) => boolean | null): Api.HousekeepingRun {
  const d = r.data
  return {
    id: r.id,
    type: d.type,
    employeeId: d.employeeId,
    trigger: d.trigger,
    slot: d.slot,
    state: d.state,
    createdAt: r.createdAt,
    ...(d.startedAt ? { startedAt: d.startedAt } : {}),
    ...(d.finishedAt ? { finishedAt: d.finishedAt } : {}),
    ...(d.requestedBy ? { requestedBy: d.requestedBy } : {}),
    stats: d.stats,
    ...(d.apply ? { apply: d.apply } : {}),
    applied: d.applied.map((a) => ({ ...a, archived: archivedOf(a.memoryId) })),
    proposalIds: d.proposalIds,
    ...(d.report ? { report: d.report } : {}),
    ...(d.note ? { note: d.note } : {}),
    ...(d.error ? { error: d.error } : {}),
  }
}

export type RunPatch = Partial<HousekeepingRunData> & Record<string, Json | undefined | object>

/**
 * Dreaming's memory of its own work, per owner (an employee, or `shared_memories`), key = owner: when each
 * memory was last reviewed (so a run that stopped at its cap is continued by the next, oldest first), and the
 * admins' override of what it may change on its own.
 */
export const DREAMING_STATE_KIND = 'dreaming_state'

export interface DreamingStateData extends Record<string, unknown> {
  owner: string
  /** Memory id -> when dreaming last reviewed it. Only current memories are kept. */
  reviewedAt: Record<string, string>
  /** Memories not in `reviewedAt` count as reviewed at this time (the last finished run before the state existed). */
  baseline?: string
  /** Overrides `DREAMING_APPLY` for this owner. */
  apply?: Api.DreamingApply
}

export type DreamingStateRecord = StoredRecord<DreamingStateData>

export const dreamingStateSchema: KindSchema = {
  kind: DREAMING_STATE_KIND,
  prefix: 'drs',
  description: "Dreaming's coverage of one owner's memories (when each was last reviewed) and the owner's apply mode.",
  core: [
    { name: 'owner', type: 'string', required: true },
    { name: 'reviewedAt', type: 'json', required: true },
    { name: 'baseline', type: 'timestamp' },
    { name: 'apply', type: 'enum', values: [...DREAMING_APPLY_MODES] },
  ],
}
