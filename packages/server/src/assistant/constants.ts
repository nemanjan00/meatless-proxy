/**
 * The dashboard assistant's identity and tools (docs/spec.md#the-dashboard-assistant). It isn't an
 * employee of the company: there is no employee record, no chat identity, no router and no
 * integrations. Its conversations are sessions owned by this reserved id, one per person, with
 * `meta.role` `assistant`. Kept free of imports, so the composition root can use it anywhere.
 */
export const ASSISTANT_EMPLOYEE_ID = 'emp_assistant'

/** `meta.role` of a person's current conversation, and of one they replaced with a new one. */
export const ASSISTANT_ROLE = 'assistant'
export const ASSISTANT_RETIRED_ROLE = 'assistant-retired'

/** Its tools, and only its: every employee's tool lists deny them (src/services.ts). */
export const ASSISTANT_TOOLS = [
  'assistant.pages',
  'assistant.navigate',
  'assistant.docs_search',
  'assistant.docs_read',
  'assistant.api_routes',
  'assistant.api_request',
  'assistant.propose_change',
] as const

/** The pattern denied to every employee. */
export const ASSISTANT_TOOL_PATTERN = 'assistant.*'

/** The record kind of a change the assistant prepared, waiting for the person's confirmation. */
export const ASSISTANT_CHANGE_KIND = 'assistant_change'
