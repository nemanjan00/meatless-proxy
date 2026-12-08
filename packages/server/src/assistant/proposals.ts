import type { Json } from '@mp/core'

/**
 * The seam for changes the person can't make themselves, or that should be reviewed first: a new
 * employee, a changed one, an admin setting. The assistant drafts them as proposals
 * (`assistant.propose_change`) and hands them to a `ProposalSink`.
 *
 * TODO(proposals): the HR/proposals mechanism (approvals of employee changes) plugs in here: it
 * implements `ProposalSink` and the composition root passes it to `registerAssistant`
 * (src/assistant/index.ts, `AssistantOptions.proposals`). Until then `noProposals` answers that
 * proposals aren't available, and the assistant says so. The assistant never approves or applies a
 * proposal itself: approving is the proposals mechanism's job, and the person who approves is never
 * the assistant.
 */
export interface ProposalInput {
  /** What it changes: `employee.create`, `employee.update`, `setting.update`, … (the sink decides what it takes). */
  kind: string
  /** One line, for the list of proposals. */
  title: string
  /** Why, and what changes, in the assistant's words (markdown). */
  summary: string
  /** The change itself, in the shape the sink expects for `kind` (e.g. the `POST /api/employees` body). */
  data: Json
  /** The record it changes, when it changes one (`{ kind: 'employee', id: 'emp_…' }`). */
  target?: { kind: string; id: string }
}

/** Who proposes: the person the assistant works for, never the assistant itself. */
export interface ProposalContext {
  /** The signed-in person the proposal is attributed to. */
  contactId: string
  /** Their access now (`viewer`, `member` or `admin`). */
  access: string
  /** The assistant conversation it came from (a session id). */
  sessionId: string
  runId: string
}

export type ProposalResult =
  | { status: 'submitted'; id: string; link?: string; message?: string }
  | { status: 'unavailable'; message: string }
  | { status: 'refused'; message: string }

export interface ProposalSink {
  /** Files a proposal for review, attributed to `ctx.contactId`. Must not apply it. */
  proposeChange(input: ProposalInput, ctx: ProposalContext): Promise<ProposalResult>
}

/** The sink until the proposals mechanism exists: nothing is filed. */
export const noProposals: ProposalSink = {
  async proposeChange() {
    return {
      status: 'unavailable',
      message:
        'Proposals are not available in this deployment yet. If the person may make the change themselves, prepare it with assistant.api_request (they confirm it); otherwise tell them who can (an admin) and where (assistant.navigate).',
    }
  },
}
