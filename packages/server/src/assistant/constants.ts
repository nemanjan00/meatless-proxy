/**
 * The dashboard assistant's identity and tools (docs/spec.md#the-dashboard-assistant). It isn't an
 * employee of the company: there is no employee record, no chat identity, no router and no
 * integrations. Its conversations are sessions owned by this reserved id, one per person, with
 * `meta.role` `assistant`. Kept free of server imports, so the composition root can use it anywhere.
 * The id and its display name come from `@mp/api`: every view shows it as "Assistant", never the bare id.
 */
export { ASSISTANT_EMPLOYEE_ID, ASSISTANT_NAME, assistantSummary, isAssistantEmployee } from '@mp/api'

/** `meta.role` of a person's current conversation, and of one they replaced with a new one. */
export const ASSISTANT_ROLE = 'assistant'
export const ASSISTANT_RETIRED_ROLE = 'assistant-retired'

/** Its own tools, and only its: every employee's tool lists deny them (src/services.ts). */
export const ASSISTANT_TOOLS = [
  'assistant.pages',
  'assistant.navigate',
  'assistant.docs_search',
  'assistant.docs_read',
  'assistant.api_routes',
  'assistant.api_request',
  'assistant.ask_employee',
] as const

/**
 * The employee-setup tools it is opted into, read-only (docs/spec.md#proposals): it reads the employees, and
 * follows the proposals its person asked for. It never drafts one: HR (an employee with `employees.propose`) is
 * the only one that creates or changes employees, so the assistant hands such a request to HR with
 * `assistant.ask_employee`. `proposals.status` shows a conversation only the proposals its person asked for
 * (`sessionPersonFor` in src/services.ts): the assistant is one id shared by everyone's conversations.
 */
export const ASSISTANT_PROPOSAL_TOOLS = ['employees.list', 'employees.get', 'proposals.status'] as const

/**
 * The context tools every employee session has (CONTEXT.md), for a conversation that grows: a tool result too big
 * for the context is kept whole and shown as a preview the runner tells the model to read on with `sessions.restore`;
 * a finished stretch can be collapsed (`sessions.rewind`), a used result offloaded, the whole compacted. Reading
 * across sessions is limited to the person's own conversations (`guardContextTools`): the assistant is one id shared
 * by everyone's. `sessions.search` is left out: it searches all of an employee's sessions, here everyone's.
 */
export const ASSISTANT_CONTEXT_TOOLS = [
  'sessions.restore',
  'sessions.offload',
  'sessions.rewind',
  'sessions.compact',
  'sessions.contents',
] as const

/** Everything it may use: its allow list, and its conversations' toolset (those registered). */
export const ASSISTANT_TOOLSET: readonly string[] = [...ASSISTANT_TOOLS, ...ASSISTANT_PROPOSAL_TOOLS, ...ASSISTANT_CONTEXT_TOOLS]

/** The pattern denied to every employee. */
export const ASSISTANT_TOOL_PATTERN = 'assistant.*'

/** The record kind of a change the assistant prepared, waiting for the person's confirmation. */
export const ASSISTANT_CHANGE_KIND = 'assistant_change'

/** The record kind of a question the assistant asked an employee for the person (`assistant.ask_employee`). */
export const ASSISTANT_ASK_KIND = 'assistant_ask'
