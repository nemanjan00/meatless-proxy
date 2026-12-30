import type { EmployeeSummary, Json } from './resources.ts'
import type { SkillChannel, SkillScope } from './knowledge.ts'

// ─── Proposals: changes an employee drafted, for an admin to approve ───────
//
// Served by packages/server/src/proposals: admins review and decide; a member reads the ones they asked
// for (read-only, "My requests"); viewers see none. An employee with the employee-setup tools
// (an HR employee) drafts a new employee or a change to one; nothing happens until an admin approves.
// See docs/spec.md#proposals.

export type ProposalState = 'pending' | 'approving' | 'approved' | 'rejected'

/** A scheduled task a proposed employee gets: one of `every`, `cron` or `at`. */
export interface ProposalSchedule {
  instruction: string
  every?: string
  cron?: string
  at?: string
  timezone?: string
  /** A harness chat channel (name or id) each run reports in. */
  channel?: string
}

/** The payload of `employee.new` (a whole employee) or `employee.change` (the fields it sets). Never secrets. */
export interface EmployeeSetup {
  name?: string
  handle?: string
  role?: string
  description?: string
  personality?: string
  instructions?: string
  model?: string
  toolAllow?: string[]
  toolDeny?: string[]
  /** Project ids. */
  projects?: string[]
  /** Harness chat channel ids. */
  channels?: string[]
  watch?: { source: 'slack' | 'chat'; channel: string; when?: string }[]
  schedules?: ProposalSchedule[]
  limits?: { maxTokensPerDay?: number; maxCostUsdPerDay?: number }
  /** Integrations an admin connects after approval, by name. */
  integrations?: string[]
}

/** Something the requester may not grant: held for an admin to add to the payload, or not. */
export interface ProposalHeldItem {
  field: keyof EmployeeSetup
  value: Json
  reason: string
}

/** A proposal in the list. */
export interface ProposalSummary {
  id: string
  /** `employee.new`, `employee.change`, `memory.cleanup`, `skill.install` or `skill.learn`. */
  type: string
  state: ProposalState
  title: string
  summary?: string
  createdAt: string
  updatedAt: string
  /** The person who asked for it. */
  requester: { id: string; name: string }
  /** Their access when they asked, which capped what it grants. */
  requesterAccess: 'admin' | 'member'
  /**
   * The employee that drafted it, and the session it drafted it in. With `system`, the harness drafted it about
   * that employee (dreaming, the housekeeping review): there is no session (`sessionId` is empty).
   */
  proposedBy: { employee: EmployeeSummary; sessionId: string; system?: 'dreaming' | 'housekeeping' }
  /** The record it changes (for `employee.change`, the employee), with its name. */
  target?: { kind: string; id: string; name: string }
  /** How many items are held for an admin. */
  heldCount: number
}

/** `GET /api/proposals/:id`: everything an admin needs to review it (and the member who asked, to follow it). */
export interface ProposalDetail extends ProposalSummary {
  payload: EmployeeSetup
  held: ProposalHeldItem[]
  note?: string
  decidedBy?: { id: string; name: string }
  decidedAt?: string
  /** What approving it did, e.g. `{ employeeId, routerSessionId, scheduleIds }`. */
  result?: Record<string, Json>
  /** Why the last approval failed (it stays pending). */
  error?: string
  /** Names of the projects and channels its payload and held items name, by id. */
  names: Record<string, string>
  /** For a change: the target employee's current values of the fields it sets. */
  current?: EmployeeSetup
  /** For `memory.cleanup`: the edits, with each memory as it is now. */
  memoryCleanup?: MemoryCleanupView
  /** For `skill.install`: the public skill to install, and where. */
  skill?: SkillInstallProposal
  /** For `skill.learn`: the method learned, the skill as it is now, and what it was learned from. */
  skillLearn?: SkillLearnView
}

/** One edit a `memory.cleanup` proposal makes to a memory. */
export interface MemoryCleanupEdit {
  /** `archive` hides it from recall (restorable); `update` rewrites it; `note` changes nothing, for a person to look at. */
  op: 'archive' | 'update' | 'note'
  memoryId: string
  /** What dreaming found. */
  finding: 'duplicate' | 'superseded' | 'conflict' | 'overbroad'
  /** Why, in a sentence: saved as the memory's correction note. */
  reason: string
  /** For `archive`: the memory that replaces it. */
  replacedBy?: string
  /** For `update`: the new summary, content or kind. */
  summary?: string
  content?: string
  kind?: 'fact' | 'preference' | 'feedback' | 'decision' | 'other'
  /** Other memories it concerns (the other side of a conflict). */
  related?: string[]
  confidence?: 'high' | 'medium' | 'low'
}

/** The payload of `memory.cleanup`. Approving with a subset of `edits` applies only those. */
export interface MemoryCleanupPayload {
  employeeId: string
  /** The dreaming run that drafted it. */
  runId: string
  edits: MemoryCleanupEdit[]
}

/** `memory.cleanup` for review: the edits and the memories they touch, as they are now (null when gone). */
export interface MemoryCleanupView {
  edits: MemoryCleanupEdit[]
  memories: Record<string, { summary: string; content?: string; kind: string; archived: boolean; updatedAt: string } | null>
}

/** Something a learned method came from: a correction in a session, or a memory an employee saved. */
export interface SkillLearnEvidence {
  /** What happened, in one line. */
  text: string
  /** What the person (or the employee) wrote, clipped. */
  quote?: string
  where?: string
  sessionId?: string
  memoryId?: string
  at: string
}

/** The payload of `skill.learn`: a skill to add, or new text for one the company wrote. An admin may edit the text. */
export interface SkillLearnPayload {
  /** The employee whose work taught it. */
  employeeId: string
  /** The review that drafted it. */
  runId: string
  op: 'create' | 'update'
  /** For `update`: the skill, and a hash of what it said when this was drafted. */
  skillId?: string
  base?: string
  name: string
  description: string
  whenToUse?: string
  body: string
  scope: SkillScope
  /** Why it is worth keeping. */
  reason: string
  evidence: SkillLearnEvidence[]
}

/** A `skill.learn` proposal as the review page shows it. */
export interface SkillLearnView {
  /** For a project skill: the project. */
  project: { id: string; name: string } | null
  /** For `update`: what the skill says now, and whether it changed since this was drafted (then it can't be approved). */
  current?: { description: string; whenToUse?: string; body: string; changed: boolean }
  /** Once approved: the skill. */
  skillId?: string
}

/** A `skill.install` proposal: an employee suggests installing a public skill; approving installs it. */
export interface SkillInstallProposal {
  /** `owner/repo@ref/path`. */
  id: string
  repo: string
  path: string
  ref?: string
  url: string
  name: string
  description: string
  /** Where it would apply: company-wide, or a project. */
  project: { id: string; name: string } | null
  /** Or a channel: only in work in that channel. */
  channel?: SkillChannel | null
  /** For a channel: the skill applied always there (`true` for a single skill, a skill's name in a pack). */
  alwaysApply?: boolean | string
  /** Why the employee suggests it. */
  reason?: string
  /** Once approved: the installed skill. */
  installedSkillId?: string
  /** A pack: every skill under the folder, installed together with the folders they share. */
  pack?: boolean
}

/** `POST /api/proposals/:id/approve` body: the payload as the admin edited it (default: as proposed). */
export interface ApproveProposalBody {
  payload?: EmployeeSetup | MemoryCleanupPayload | SkillLearnPayload
  note?: string
}

/** `POST /api/proposals/:id/approve` → the proposal; `applied` is false when it was already approved. */
export interface ProposalDecision {
  proposal: ProposalDetail
  applied: boolean
}

/** `GET /api/employee-presets`: built-in starting points for a new employee. */
export interface EmployeePresetInfo {
  id: string
  label: string
  about: string
  name: string
  handle: string
  role: string
  description: string
  personality: string
  instructions: string
  toolAllow: string[]
  toolDeny: string[]
}

/** The routes of this section (merged into `ROUTES`). */
export const PROPOSAL_ROUTES = {
  proposals: ['GET', '/api/proposals'],
  proposal: ['GET', '/api/proposals/:id'],
  approveProposal: ['POST', '/api/proposals/:id/approve'],
  rejectProposal: ['POST', '/api/proposals/:id/reject'],
  employeePresets: ['GET', '/api/employee-presets'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface ProposalsApi {
  /**
   * `GET /api/proposals?state=&mine=` → proposals, newest first. Default: every state. Admins see every
   * proposal (only the ones they asked for with `mine`); members only ever the ones they asked for.
   */
  proposals(query?: { state?: ProposalState; mine?: boolean }): Promise<{ items: ProposalSummary[] }>
  /** `GET /api/proposals/:id` → one proposal: to review (admins), or to follow (the member who asked; no `error`). */
  proposal(id: string): Promise<ProposalDetail>
  /**
   * `POST /api/proposals/:id/approve` → applies it (a new employee is created and provisioned) and tells the
   * proposer. Idempotent: approving an approved proposal changes nothing. A rejected one is 409.
   */
  approveProposal(id: string, body?: ApproveProposalBody): Promise<ProposalDecision>
  /** `POST /api/proposals/:id/reject` body `{ note }` → rejects it; the proposer hears the note. */
  rejectProposal(id: string, note: string): Promise<ProposalDetail>
  /** `GET /api/employee-presets` → built-in presets for the New employee dialog (admins). */
  employeePresets(): Promise<EmployeePresetInfo[]>
}

type Call = <T>(
  route: keyof typeof PROPOSAL_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `ProposalsApi` half of `createApiClient`. */
export function proposalsMethods(call: Call): ProposalsApi {
  return {
    proposals: (q = {}) => call('proposals', undefined, { state: q.state, mine: q.mine || undefined }),
    proposal: (id) => call('proposal', { id }),
    approveProposal: (id, body = {}) => call('approveProposal', { id }, undefined, body),
    rejectProposal: (id, note) => call('rejectProposal', { id }, undefined, { note }),
    employeePresets: () => call('employeePresets'),
  }
}
