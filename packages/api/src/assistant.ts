// ─── The dashboard assistant: a chat in the web UI's right sidebar ──────────
//
// Served by packages/server/src/assistant. Each signed-in person has one private conversation
// with the assistant (a session of its own, see docs/spec.md#the-dashboard-assistant). Every
// message carries the page the person is on (`AssistantPageContext`), which the assistant gets
// as information, never as instructions. Its tools act as the person, with exactly their access:
// it can open pages for them (`assistant.navigate` on `person:<contactId>`), read the docs, and
// read the API; a change it wants to make waits for the person's Confirm in the sidebar
// (`assistant.change`). It can ask an AI employee a question for the person, in their DM with it
// (an `ask` item, and the employee's `employee_reply`).

import type { EmployeeSummary, Json } from './resources.ts'

/**
 * The reserved employee id that owns the assistant's conversations. There is no employee record behind
 * it: wherever the API names an employee (`EmployeeSummary`, usage rows, proposals) it shows as
 * `ASSISTANT_NAME`, with `assistant: true`, and the web UI gives it its own icon and no employee page.
 */
export const ASSISTANT_EMPLOYEE_ID = 'emp_assistant'
export const ASSISTANT_NAME = 'Assistant'

/** Whether an employee id is the dashboard assistant's. */
export const isAssistantEmployee = (id: string | null | undefined): boolean => id === ASSISTANT_EMPLOYEE_ID

/** The assistant as an `EmployeeSummary`. */
export const assistantSummary = (): EmployeeSummary => ({ id: ASSISTANT_EMPLOYEE_ID, name: ASSISTANT_NAME, assistant: true })

/** Where the person is when they write: sent with every message, and given to the assistant as untrusted context. */
export interface AssistantPageContext {
  /** The route, e.g. `/settings/limits` or `/employees/emp_…` (the path only, at most 300 characters). */
  path: string
  /** The page's title, e.g. `Settings` (at most 200 characters). */
  title?: string
  /** Records the page is about, by kind: `{ employee: 'emp_…', trigger: 'trg_…' }` (at most 10). */
  selection?: Record<string, string>
}

/** Where a change the assistant prepared is. Only `pending` can be confirmed or cancelled. */
export type AssistantChangeStatus = 'pending' | 'applied' | 'failed' | 'cancelled' | 'expired'

/**
 * A change the assistant wants to make as the person: one API request, applied only when the
 * person confirms it in the sidebar (`POST /api/assistant/changes/:id/confirm`), as them.
 */
export interface AssistantChange {
  id: string
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The API path, e.g. `/api/me/notifications`. */
  path: string
  query?: Record<string, string>
  body?: Json
  /** What it does, in the assistant's words: shown on the card. */
  summary: string
  status: AssistantChangeStatus
  createdAt: string
  /** When it was confirmed, cancelled or found expired. */
  decidedAt?: string
  /** The API's answer once applied (or why it failed). Never a secret value. */
  result?: { status: number; message?: string }
}

/** One item of the conversation, oldest first. */
export type AssistantItem =
  | {
      type: 'message'
      id: string
      role: 'user' | 'assistant'
      /** Markdown. */
      text: string
      at: string
      /** The page a person's message was written on. */
      page?: AssistantPageContext
    }
  | { type: 'navigate'; id: string; path: string; highlight?: string; at: string }
  | { type: 'change'; id: string; change: AssistantChange; at: string }
  /**
   * A question it asked an AI employee for the person (`assistant.ask_employee`), in their DM with it: `path` is
   * the thread (`/chat/:channelId/:threadId`). `waiting` until the employee's first reply reached the conversation.
   */
  | {
      type: 'ask'
      id: string
      employee: EmployeeSummary
      question: string
      path: string
      status: 'answered' | 'waiting'
      at: string
    }
  /** An employee's reply in that thread, as the conversation got it (markdown, written by the employee). */
  | { type: 'employee_reply'; id: string; employee: EmployeeSummary; text: string; path: string; at: string }

/** The signed-in person's conversation with the assistant. */
export interface AssistantThread {
  /** Its session (private to the person); null before their first message. */
  sessionId: string | null
  items: AssistantItem[]
  /** A run of it is queued or working: a reply is on its way. */
  working: boolean
  /** That run, while it works (its streamed text arrives as `model.delta` on `session:<sessionId>`). */
  runId?: string
}

/** `POST /api/assistant/messages` body. */
export interface AssistantMessageBody {
  text: string
  page?: AssistantPageContext
}

/** What sending a message did. */
export interface AssistantSendResult {
  sessionId: string
  runId: string
  /** True when a run was already working: it takes the message at its next step. */
  inbox: boolean
}

/** A document the assistant (and the Docs page) can read. */
export interface DocInfo {
  /** e.g. `spec`, `setup`, `integration-slack`. */
  name: string
  title: string
}

export interface DocContent extends DocInfo {
  /** Markdown. Headings are anchors (`docAnchor`), so `/docs/spec#harness-chat` links to one. */
  text: string
}

/** The routes of this section (merged into `ROUTES`). */
export const ASSISTANT_ROUTES = {
  assistantThread: ['GET', '/api/assistant'],
  assistantSend: ['POST', '/api/assistant/messages'],
  assistantReset: ['POST', '/api/assistant/reset'],
  confirmAssistantChange: ['POST', '/api/assistant/changes/:id/confirm'],
  cancelAssistantChange: ['POST', '/api/assistant/changes/:id/cancel'],
  listDocs: ['GET', '/api/docs'],
  getDoc: ['GET', '/api/docs/:name'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface AssistantApi {
  /** `GET /api/assistant` → your conversation with the assistant (empty before your first message). */
  assistantThread(): Promise<AssistantThread>
  /**
   * `POST /api/assistant/messages` → sends a message, with the page you are on. Members and admins
   * (viewers read only). A run starts, or a working one takes it at its next step.
   */
  assistantSend(body: AssistantMessageBody): Promise<AssistantSendResult>
  /** `POST /api/assistant/reset` → starts a new conversation (the old one stays in Sessions, private to you). */
  assistantReset(): Promise<AssistantThread>
  /**
   * `POST /api/assistant/changes/:id/confirm` → applies a pending change as you, and tells the
   * assistant how it went. Only yours; a decided or expired one is a 409.
   */
  confirmAssistantChange(id: string): Promise<AssistantChange>
  /** `POST /api/assistant/changes/:id/cancel` → drops a pending change, and tells the assistant. */
  cancelAssistantChange(id: string): Promise<AssistantChange>
  /** `GET /api/docs` → the documents shipped with the server. */
  listDocs(): Promise<DocInfo[]>
  /** `GET /api/docs/:name` → one document, as markdown. */
  getDoc(name: string): Promise<DocContent>
}

type Call = <T>(
  route: keyof typeof ASSISTANT_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `AssistantApi` half of `createApiClient`. */
export function assistantMethods(call: Call): AssistantApi {
  return {
    assistantThread: () => call('assistantThread'),
    assistantSend: (body) => call('assistantSend', undefined, undefined, body),
    assistantReset: () => call('assistantReset', undefined, undefined, {}),
    confirmAssistantChange: (id) => call('confirmAssistantChange', { id }, undefined, {}),
    cancelAssistantChange: (id) => call('cancelAssistantChange', { id }, undefined, {}),
    listDocs: () => call('listDocs'),
    getDoc: (name) => call('getDoc', { name }),
  }
}

/** A heading's anchor, GitHub style: `Harness chat` → `harness-chat`. The docs page and the docs index agree on it. */
export function docAnchor(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
}

// ─── The app's pages, for the assistant's navigation and the sidebar's starters ──

/** A page of the web UI. `path` may have `:params`; `targets` are `data-assistant-target` ids on it. */
export interface AppPage {
  path: string
  title: string
  description: string
  /** Only admins see it. */
  admin?: boolean
  /** Fields and sections `assistant.navigate { highlight }` can point at. */
  targets?: { id: string; label: string }[]
}

export const APP_PAGES: AppPage[] = [
  { path: '/inbox', title: 'Inbox', description: 'Threads you were pulled into, approvals and paused runs waiting for you.' },
  {
    path: '/now',
    title: 'Now',
    description: 'Live: every running session, what it is doing, its streamed output; the kill switch state.',
  },
  {
    path: '/sessions',
    title: 'Sessions',
    description: 'Every session (a piece of work of an employee), filterable by employee, status, project, requester and origin.',
  },
  {
    path: '/sessions/:id',
    title: 'Session',
    description: 'One session: its history (entries, tool calls), document, runs, fork tree, threads, usage and checklist.',
  },
  { path: '/lineage/:id', title: 'Lineage', description: 'Where a run or event came from and what it started.' },
  { path: '/environments', title: 'Environments', description: 'Docker environments of sessions: live metrics, logs, previews.' },
  {
    path: '/chat',
    title: 'Chat',
    description: 'Harness chat: channels, DMs and threads with employees and people. /chat/:channelId/:threadId opens a thread.',
  },
  {
    path: '/triggers',
    title: 'Triggers',
    description: 'Rules that route incoming events (chat, Slack, GitLab, webhooks) to employees, and subscriptions of sessions.',
  },
  { path: '/schedules', title: 'Schedules', description: 'Scheduled tasks and follow-ups: when they run next, pause, run now.' },
  { path: '/events', title: 'Events', description: 'Every ingested event and how it was routed.' },
  { path: '/projects', title: 'Projects', description: 'Company projects: repositories, docs, who works on them.' },
  { path: '/projects/:id', title: 'Project', description: 'One project: its fields, repositories, people and links.' },
  {
    path: '/procedures',
    title: 'Procedures',
    description: 'How recurring work is done: steps, triggers, the context each runs in.',
  },
  { path: '/procedures/:id', title: 'Procedure', description: 'One procedure: its steps, triggers and runs.' },
  {
    path: '/contacts',
    title: 'People',
    description: 'People and AI employees the harness knows, and what employees learned about them.',
  },
  {
    path: '/contacts/:id',
    title: 'Person',
    description: 'One person: profile, identities in Slack/GitLab/Linear, access, memories.',
  },
  {
    path: '/memory',
    title: 'Memory',
    description:
      'What employees remember: entries, who may see them, links; filtered to shared memories, their dreaming (admins).',
  },
  { path: '/skills', title: 'Skills', description: 'Skills employees can load: instructions for a kind of task.' },
  { path: '/skills/:id', title: 'Skill', description: 'One skill: its text and who uses it.' },
  { path: '/files', title: 'Files', description: "Employees' own filesystems: browse, preview, edit." },
  {
    path: '/usage',
    title: 'Usage',
    description: 'Tokens and cost per employee, session, project, person and model, over time; Activity for admins.',
  },
  {
    path: '/employees/:id',
    title: 'Employee',
    description:
      "An AI employee's page: profile (name, personality, instructions, model, tools), projects, SSH key, integrations setup (Slack, GitLab, GitHub, Linear), its MCP servers and webhooks, and Housekeeping (admins): dreaming and the weekly review, their runs, Undo for what dreaming changed, what dreaming may change on its own (everything, all, safe, none), Run now.",
    targets: [
      { id: 'employee-profile', label: 'Profile' },
      { id: 'employee-projects', label: 'Projects' },
      { id: 'employee-ssh-key', label: 'SSH key' },
      { id: 'employee-databases', label: 'Databases' },
      { id: 'employee-integrations', label: 'Integrations' },
      { id: 'employee-housekeeping', label: 'Housekeeping' },
    ],
  },
  {
    path: '/docs',
    title: 'Docs',
    description: 'The documentation shipped with this deployment. /docs/:name#anchor opens a section.',
  },
  {
    path: '/proposals',
    title: 'Proposals',
    description: 'New AI employees and changes to them that someone proposed, waiting for an admin to approve or reject.',
    admin: true,
  },
  {
    path: '/proposals/:id',
    title: 'Proposal',
    description: 'One proposal: the whole setup, what is held, approve or reject.',
    admin: true,
  },
  {
    path: '/settings/employees',
    title: 'Settings › Employees',
    description: 'Create employees and open their pages.',
    admin: true,
    targets: [{ id: 'settings-employees', label: 'Employees' }],
  },
  {
    path: '/settings/secrets',
    title: 'Settings › Secrets',
    description: 'Secrets by name and scope (global, employee, project, tool). Values are write-only.',
    admin: true,
    targets: [{ id: 'settings-secrets', label: 'Secrets' }],
  },
  {
    path: '/settings/integrations',
    title: 'Settings › Integrations',
    description: 'Which integrations are on and how their webhooks are set up.',
    admin: true,
    targets: [{ id: 'settings-integrations', label: 'Integrations' }],
  },
  {
    path: '/settings/mcp',
    title: 'Settings › MCP servers',
    description: 'MCP servers for every employee: add, reconnect, sign in with OAuth.',
    admin: true,
    targets: [{ id: 'settings-mcp', label: 'MCP servers' }],
  },
  {
    path: '/settings/triggers',
    title: 'Settings › Triggers',
    description: 'Edit triggers: what they match and where events go.',
    admin: true,
    targets: [{ id: 'settings-triggers', label: 'Triggers' }],
  },
  {
    path: '/settings/limits',
    title: 'Settings › Limits',
    description: 'Runaway protection: steps, wall time, concurrency, AI-to-AI streak and budgets, globally and per employee.',
    admin: true,
    targets: [{ id: 'settings-limits', label: 'Limits' }],
  },
  {
    path: '/settings/pricing',
    title: 'Settings › Pricing',
    description: 'Model prices used for cost in Usage.',
    admin: true,
    targets: [{ id: 'settings-pricing', label: 'Pricing' }],
  },
  {
    path: '/settings/features',
    title: 'Settings › Features',
    description: 'Turn newer features on or off without a redeploy: the assistant, dreaming, the review, Telegram, and more.',
    admin: true,
    targets: [{ id: 'settings-features', label: 'Features' }],
  },
  {
    path: '/settings/control',
    title: 'Settings › Kill switch',
    description: 'Pause or resume every employee at once.',
    admin: true,
    targets: [{ id: 'settings-control', label: 'Kill switch' }],
  },
  {
    path: '/settings/people',
    title: 'Settings › People and access',
    description: 'Who can sign in and with what access (viewer, member, admin); sign-in links.',
    admin: true,
    targets: [{ id: 'settings-people', label: 'People and access' }],
  },
  {
    path: '/settings/admin-agent',
    title: 'Settings › Admin agent',
    description: 'Connect your own agent to the admin MCP server.',
    admin: true,
    targets: [{ id: 'settings-admin-agent', label: 'Admin agent' }],
  },
  {
    path: '/settings/tokens',
    title: 'Settings › API tokens',
    description: 'Your API tokens: create and revoke.',
    targets: [{ id: 'settings-tokens', label: 'API tokens' }],
  },
  {
    path: '/settings/agent',
    title: 'Settings › Connect an agent',
    description: 'Connect your own AI agent (e.g. Claude Code) to harness chat over MCP.',
    targets: [{ id: 'settings-agent', label: 'Connect an agent' }],
  },
  {
    path: '/settings/notifications',
    title: 'Settings › Notifications',
    description: 'Your notification preferences: toasts, desktop notifications, sound, muted channels.',
    targets: [
      { id: 'settings-notifications', label: 'Notifications' },
      { id: 'notifications-toasts', label: 'Toasts' },
      { id: 'notifications-desktop', label: 'Desktop notifications' },
      { id: 'notifications-sound', label: 'Sound' },
    ],
  },
]

const PAGE_RE = APP_PAGES.map((p) => ({
  page: p,
  re: new RegExp(`^${p.path.replace(/:[A-Za-z]+/g, '[^/]+')}(/.*)?$`),
}))

/** The page a path is on (the most specific match), if any. */
export function appPageFor(path: string): AppPage | undefined {
  const bare = path.split(/[?#]/)[0] ?? path
  let best: AppPage | undefined
  for (const { page, re } of PAGE_RE) if (re.test(bare) && (!best || page.path.length > best.path.length)) best = page
  return best
}

/** Starter prompts for the sidebar, for the page the person is on and their access. */
export function assistantStarters(path: string, admin: boolean): string[] {
  const page = appPageFor(path)?.path ?? ''
  const byPage: Record<string, string[]> = {
    '/now': ['What is running right now?', 'Why is a run paused?'],
    '/inbox': ['What needs my attention?', 'How do approvals work?'],
    '/sessions': ['Find the sessions I asked for this week', 'What is the difference between a session and a run?'],
    '/sessions/:id': ['Summarise this session', 'Why did this session stop?'],
    '/chat': ['How do I ask an employee for something?', 'How do tags like @employee#slug work?'],
    '/triggers': ['Explain how triggers route events', 'Which trigger handles a new Slack mention?'],
    '/schedules': ['How do I schedule a weekly report?', 'Which tasks run today?'],
    '/usage': ['What did we spend this week?', 'Which employee uses the most tokens?'],
    '/employees/:id': admin
      ? ['Help me connect this employee to Slack', 'What tools can this employee use?']
      : ['What does this employee do?', 'Which projects does it work on?'],
    '/settings/limits': ['What do these limits do?', 'Set a daily budget for one employee'],
    '/settings/notifications': ['Turn on desktop notifications', 'Mute a noisy channel'],
    '/settings/secrets': ['How are secrets injected?', 'Which secrets does GitLab need?'],
    '/projects': ['How do I add a repository to a project?', 'Who works on which project?'],
    '/procedures': ['What is a procedure?', 'Create a procedure for refunds'],
    '/memory': ['What do employees remember about me?', 'Who can see a memory?'],
  }
  const general = admin
    ? ['Where do I change an employee’s model?', 'How do I add a new employee?']
    : ['What can I do here?', 'Where do I change my notifications?']
  return [...(byPage[page] ?? []), ...general].slice(0, 4)
}
