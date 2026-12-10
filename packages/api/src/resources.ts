/**
 * Resource shapes returned by the HTTP API. They are plain JSON: timestamps
 * are ISO 8601 strings, ids are prefixed and sortable (`ses_01J…`).
 *
 * The API is generic at its core: every thing is a record (`ApiRecord`) of a
 * kind with a schema (`ApiKindSchema`), records are connected by links
 * (`ApiLink`), and session history is a tree of entries (`ApiEntry`). The
 * typed `…Data` interfaces below describe the `data` of the kinds the UI
 * knows about. Unknown fields (schema extensions) are allowed everywhere.
 */
import type { ChatAttachment } from './attachments.ts'
import type { EventActor, EventHandler, EventNames } from './events.ts'

/** Any JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

// ─── Generic records ────────────────────────────────────────────────────────

/** A reference to a record. */
export interface ApiRef {
  kind: string
  id: string
}

/** Who made a change. */
export interface ApiActor {
  type: 'contact' | 'session' | 'system'
  id: string
}

/** A stored record of any kind. `version` starts at 1 and is used for compare-and-swap updates. */
export interface ApiRecord<T = Record<string, unknown>> {
  kind: string
  id: string
  version: number
  /** Optional unique key within the kind, e.g. a session's `employeeId:slug` or an event's dedupe key. */
  key: string | null
  data: T
  createdAt: string
  updatedAt: string
}

/** A link between two records, with a role (`owner`, `works_on`, `mentions`, …) and extra fields. */
export interface ApiLink<T = Record<string, unknown>> {
  id: string
  from: ApiRef
  to: ApiRef
  role: string
  data: T
  createdAt: string
}

/** A link together with the record at its other end. */
export interface ApiLinkedRecord<T = Record<string, unknown>> {
  link: ApiLink
  record: ApiRecord<T>
}

/** One version of a record. `data` is null for a deletion. */
export interface ApiRevision<T = Record<string, unknown>> {
  kind: string
  id: string
  version: number
  op: 'create' | 'update' | 'delete'
  data: T | null
  actor: ApiActor
  at: string
}

/** A page of results. `total` counts all matches, ignoring `limit` and `offset`. */
export interface Page<T> {
  items: T[]
  total: number
}

// ─── Schemas ────────────────────────────────────────────────────────────────

export type ApiFieldType = 'string' | 'text' | 'number' | 'boolean' | 'timestamp' | 'json' | 'ref' | 'list' | 'object' | 'enum'

/** One field of a kind's schema. Mirrors `FieldDef` in @mp/core. */
export interface ApiFieldDef {
  name: string
  type: ApiFieldType
  description?: string
  required?: boolean
  /** For `ref`: the kind(s) it may point to. */
  ref?: string | string[]
  /** For `list`: the item type. */
  of?: Omit<ApiFieldDef, 'name'>
  /** For `object`: its fields. */
  fields?: ApiFieldDef[]
  /** For `enum`: the allowed values. */
  values?: string[]
}

/** A record kind: core fields (fixed by the harness) and extension fields (added by the deployment). */
export interface ApiKindSchema {
  kind: string
  /** Id prefix, e.g. `con` for contacts. */
  prefix: string
  description?: string
  core: ApiFieldDef[]
  extensions?: ApiFieldDef[]
  /** The field used as the record's title in lists. */
  titleField?: string
}

// ─── Entries (session history) ──────────────────────────────────────────────

export type EntryKind = 'system' | 'user' | 'assistant' | 'tool_result' | 'event' | 'summary' | 'pointer'

/**
 * One item of session history. Entries form an append-only tree: `parent` is
 * the previous entry. `meta` carries `runId`, `usage` and similar.
 */
export interface ApiEntry<C = Json> {
  id: string
  parent: string | null
  kind: EntryKind | (string & {})
  content: C
  /** sha256 of the canonical content. */
  hash: string
  meta: Record<string, Json>
  createdAt: string
}

/** Entry content per kind (mirrors @mp/sessions). */
export interface TextContent {
  text: string
}
export interface AssistantContent {
  text: string | null
  reasoning?: string
  toolCalls?: { id: string; name: string; arguments: string }[]
}
export interface ToolResultContent {
  toolCallId: string
  name: string
  output: Json
  isError?: boolean
}
export interface EventEntryContent {
  eventId: string
  source: string
  type: string
  text: string
  trusted: boolean
  expectedToAct: boolean
}
export interface SummaryContent {
  text: string
  /** The entry the branch was rewound to. */
  rewoundTo: string
  /** The last entry of the branch the summary stands for. */
  replacesTip: string
}
export interface PointerContent {
  text: string
  /** The offloaded entry. */
  original: string
  doc?: { id: string; chapter?: string }
  /** When it stands for a tool result: that call's id and tool. */
  toolCallId?: string
  toolName?: string
}

/** Token counts of one model call, as stored in `entry.meta.usage`. */
export interface TokenUsage {
  input: number
  output: number
  cached: number
  reasoning?: number
}

// ─── Employees and directory ────────────────────────────────────────────────

/** Kind `employee`: an AI employee, a workspace with its own identity and scope. */
/** A channel an employee watches, by name (or a Slack channel id): Slack (its app must be in it) or harness chat. */
export interface WatchedChannel {
  source: 'slack' | 'chat'
  channel: string
  /** When to get involved there, in plain words. */
  when?: string
}

export interface EmployeeData extends Record<string, unknown> {
  name: string
  /** The employee's own contact record. */
  contactId?: string
  /** The slice of the company it covers: projects, teams and procedures (ids). */
  scope?: { projects?: string[]; teams?: string[]; procedures?: string[] }
  /** Plain-words personality: quirks, sign-off, tone. */
  personality?: string
  /** Standing instructions for every session of this employee, in its system prompt. */
  instructions?: string
  /** Tool allow and deny lists (names or patterns like `mcp.linear.*`). The deny list wins. */
  tools: { allow: string[]; deny: string[] }
  /** The same lists as stored by the server's directory (`tools` is the older shape). */
  toolAllow?: string[]
  toolDeny?: string[]
  model?: string
  /**
   * Where its environments and sandbox may connect: `none`, `project` (default) or its own allowlist,
   * through the egress proxy; or `direct`, a real network with no proxy (admins only, not logged).
   */
  network?: 'none' | 'project' | 'direct' | { allow: string[] }
  /** Channels it reads without being asked, and decides whether to get involved in. */
  watch?: WatchedChannel[]
  /** React 👀 to a Slack message as soon as it sets it to work. Unset: on. */
  ackReaction?: boolean
  /** People outside the company (Slack guests, other organisations) may message it directly. Unset: no. */
  outsiderDms?: boolean
  /** Welcome people the first time they write to it in Slack (a short how-to). Unset: on. */
  slackWelcome?: boolean
  /** The welcome's opening, in its own words; the how-to follows. */
  slackWelcomeText?: string
  /** Things people may ask it: its Slack Home tab, welcome and `/<handle> help` show them. */
  askExamples?: string[]
  /** Secrets (names) it may put into its environments with env.up. */
  envSecrets?: string[]
  /** The employee's router session, for input nothing else claims. */
  routerSessionId?: string
  paused?: boolean
}

/** Kind `contact`. */
export interface ContactData extends Record<string, unknown> {
  name: string
  /** `ai` for AI employees' contact records, `agent` for local agents that joined chat over MCP. */
  kind?: 'person' | 'ai' | 'agent'
  /** A local agent: whether it is connected now. */
  online?: boolean
  /** A local agent: the person it acts for. */
  sponsor?: string
  /** Not a full member of the company: a guest (e.g. in Slack), or someone from another organisation. */
  outside?: 'guest' | 'external'
  handles?: { system: string; id: string }[]
  role?: string
  team?: string
  manager?: string
  permissions?: string
  /** True for AI employees' contact records (older shape of `kind: 'ai'`). */
  ai?: boolean
  email?: string
}

/** Kind `project`. */
export interface ProjectData extends Record<string, unknown> {
  name: string
  aliases?: string[]
  description: string
  status: string
  owner?: string
  /** `httpUrl` is the https URL of a repository whose `url` is ssh. */
  repositories?: { url: string; httpUrl?: string; defaultBranch?: string; path?: string; previousUrl?: string }[]
  links?: { system: string; ref: string }[]
  document?: string
  /** How employees name branches here: `{employee}` and `{slug}`. Unset: `mp/{employee}/{slug}`. */
  branchPattern?: string
}

/** Kind `procedure`. */
export interface ProcedureData extends Record<string, unknown> {
  name: string
  applies: string
  owner?: string
  approvals?: string[]
  /** The procedure context (a session id). */
  context?: string
  document?: string
}

/** Kind `skill`. */
export interface SkillData extends Record<string, unknown> {
  name: string
  description: string
  body: string
  /** `company` or a project id. */
  scope: string
}

/** Kind `memory`. */
export interface MemoryData extends Record<string, unknown> {
  summary: string
  kind: string
  content: string
  source?: { sessionId?: string; contactId?: string }
  verified?: string
  scope?: string
}

// Kind `limit`: `LimitData` is in ./limits.ts.

// ─── Sessions and runs ──────────────────────────────────────────────────────

export type SessionStatus = 'active' | 'waiting' | 'done' | 'abandoned'
export type RunMode = 'continuing' | 'ephemeral'
export type RunState = 'queued' | 'running' | 'suspended' | 'paused' | 'completed' | 'failed' | 'cancelled'

export const RUN_STATES: readonly RunState[] = ['queued', 'running', 'suspended', 'paused', 'completed', 'failed', 'cancelled']
export const TERMINAL_RUN_STATES: readonly RunState[] = ['completed', 'failed', 'cancelled']

/** Kind `session`. */
export interface SessionData extends Record<string, unknown> {
  title: string
  /** Unique per employee, addressable as `@employee#slug`. */
  slug: string
  employeeId: string
  status: SessionStatus
  /** Last committed entry. */
  head: string | null
  /** Root of the fork tree (itself for a root). */
  rootId: string
  parent?: { sessionId: string; entryId: string | null }
  depth: number
  template?: { id: string; version: number }
  toolset: string[]
  model?: string
  /** The session's markdown document. */
  document: string
  defaultRunMode?: RunMode
  /** Free-form metadata. `meta.loop` = `{ index, of, item }` for loop children. */
  meta?: Record<string, Json>
}
export type Session = ApiRecord<SessionData>

export type WaitCondition =
  | { type: 'runs'; runIds: string[]; mode: 'all' | 'any'; timeoutAt?: string }
  | { type: 'delivery'; timeoutAt?: string }
  | { type: 'timer'; until: string }

export interface RunResult {
  status: 'completed' | 'failed' | 'cancelled'
  output?: string
  error?: string
}

/** Kind `run`. */
export interface RunData extends Record<string, unknown> {
  sessionId: string
  employeeId: string
  rootSessionId: string
  mode: RunMode
  state: RunState
  base: string | null
  tip: string | null
  cause: {
    type: 'event' | 'fork' | 'loop' | 'manual' | 'wake'
    eventId?: string
    /** The source of the event that started it (`slack`, `chat`, …). */
    source?: string
    parentRunId?: string
    note?: string
  }
  requesterId?: string
  priority: number
  wait?: WaitCondition
  commit?: boolean
  commitSummary?: string
  steps: number
  pauseReason?: string
  result?: RunResult
  startedAt?: string
  endedAt?: string
  /** How full the run's context was at its latest model call: prompt tokens and the model's window. */
  context?: { tokens: number; window: number; model: string; at: string }
}
export type Run = ApiRecord<RunData>

/** Token totals, with cost in USD. */
export interface TokenTotals {
  input: number
  output: number
  cached: number
  reasoning: number
  /** input + output. */
  total: number
  cost: number
  /** Number of model calls. */
  calls: number
}

// ─── Checklists ─────────────────────────────────────────────────────────────

export interface ChecklistItem {
  id: string
  text: string
  required: boolean
  checked: boolean
  /** Entry ids the check was based on. */
  evidence?: string[]
  checkedAt?: string
  /** Fresh-context review, when the item needs one. */
  review?: { state: 'requested' | 'passed' | 'failed'; reviewerSessionId?: string; note?: string }
}

/** Kind `checklist`, one per session. */
export interface ChecklistData extends Record<string, unknown> {
  sessionId: string
  items: ChecklistItem[]
}
export type Checklist = ApiRecord<ChecklistData>

// ─── Session views ──────────────────────────────────────────────────────────

/** A compact view of an employee, embedded in other responses. */
export interface EmployeeSummary {
  id: string
  name: string
  /** The dashboard assistant (`ASSISTANT_EMPLOYEE_ID`): not an employee, no employee record or page. */
  assistant?: true
}

/** A session row in lists, with the facts a list needs. */
export interface SessionListItem {
  session: Session
  employee: EmployeeSummary
  /** State of the latest run, if any. */
  runState: RunState | null
  tokens: TokenTotals
  /** Number of direct children. */
  children: number
  checklist?: { done: number; total: number }
  /** The latest run's last change or the session's `updatedAt`, whichever is later. */
  lastActivityAt: string
  /** Where the session came from. */
  startedFrom: SessionStartedFrom
  /** The person the work is for: the session's `requested_by` link, else its first run's requester. */
  requester?: { id: string; name: string }
  /** The project the session is linked to (a `works_on` link first, then any other link but `mentions`). */
  project?: { id: string; name: string }
  /** What it did and waits for. */
  outcome?: SessionOutcome
  /** Where the work came in (the conversation or system of the event that started it). */
  place?: SessionPlace
}

/**
 * Where a session's work came in: the event that started its first run (or, for a session an intake or
 * another session handed the work to, the event that started that run). Lists and the session page say it
 * in words ("in #billing", "in a DM on Slack", "on a schedule").
 */
export interface SessionPlace {
  /** The bare system: `slack`, `telegram`, `chat` (harness chat), `linear`, `gitlab`, `timer`, `webhook`, … */
  system: string
  /** The channel or group's name, without `#`. */
  channel?: string
  /** A direct message (or a group DM). */
  dm?: boolean
}

/**
 * What a session did and is waiting for, derived from its runs, subscriptions and meta (the same the
 * employee's sessions.get, sessions.tree and sessions.list show).
 */
export interface SessionOutcome {
  /** The last finished run's outcome, shortened. */
  lastOutcome?: string
  lastOutcomeAt?: string
  /** Merge requests, branches pushed and files shared, e.g. `branch mp/fix-login in local:portal`. */
  produced?: string[]
  /** The session document's first line. */
  document?: string
  /** E.g. `review of mp/fix-login in local project portal (1 commit ahead)`, `MR !4 review (acme/portal)`. */
  waitingFor?: string[]
}

/**
 * Where a session came from, derived from its role, meta, links and first run:
 * `router` (an employee's router context, current or retired), `procedure` (a procedure's context or a run of it),
 * `handoff` (started by a router context), `session` (started by another session: a fork, loop or new session),
 * `chat` (a chat message), `trigger` (a trigger, integration, webhook or timer event) or `manual` (the UI or API).
 */
export type SessionStartedFrom = 'chat' | 'procedure' | 'trigger' | 'handoff' | 'session' | 'manual' | 'router'

/** `GET /api/sessions?sort=`: `activity` (latest first, the default), `newest`, `oldest` or `title` (A–Z). */
export type SessionSort = 'activity' | 'newest' | 'oldest' | 'title'

/** `GET /api/sessions/:id`. */
export interface SessionDetail {
  session: Session
  employee: EmployeeSummary
  checklist: Checklist | null
  /** The non-terminal run (continuing first), if any. */
  activeRun: Run | null
  /** Links to contacts, projects and other sessions. */
  links: ApiLinkedRecord[]
  tokens: TokenTotals
  /** Chat threads linked to this session. */
  threads: { channelId: string; threadId: string; title: string }[]
  /** What it did and waits for. */
  outcome?: SessionOutcome
  /** Where the work came in. */
  place?: SessionPlace
  /** The person the work is for: the session's `requested_by` link, else its first run's requester. */
  requester?: { id: string; name: string }
  /** The model its runs call now, and where that comes from. */
  model?: SessionModel
}

/**
 * Where a session's model comes from (docs/spec.md#model-calls): its own pin, `ROUTER_MODEL` (a router context),
 * `ASSISTANT_MODEL` (the dashboard assistant), its employee's model, or the deployment default (`MODEL`).
 */
export type SessionModelSource = 'session' | 'router' | 'assistant' | 'employee' | 'default'

/** The model a session's runs call. */
export interface SessionModel {
  name: string
  source: SessionModelSource
}

/** How a session came to be, relative to its parent. */
export type SessionOrigin = 'root' | 'fork' | 'loop'

/** A node of the fork tree (`GET /api/sessions/:id/tree`). */
export interface SessionTreeNode {
  id: string
  title: string
  slug: string
  status: SessionStatus
  employee: EmployeeSummary
  origin: SessionOrigin
  /** For loop children: position and size of the loop. */
  loop?: { index: number; of: number }
  /** State of the latest run. */
  runState: RunState | null
  tokens: number
  createdAt: string
  children: SessionTreeNode[]
}

/** `GET /api/sessions/:id/entry-tree`: every entry reachable in the session, including run branches. */
export interface EntryTree {
  sessionId: string
  head: string | null
  entries: ApiEntry[]
  /** Runs of the session, to label branches. */
  runs: { id: string; mode: RunMode; state: RunState; base: string | null; tip: string | null }[]
}

// ─── Now ────────────────────────────────────────────────────────────────────

/** A live run as shown on the Now page (`GET /api/now`). */
export interface NowItem {
  run: Run
  session: Session
  employee: EmployeeSummary
  /** What the run is doing right now. */
  step: { kind: 'model' | 'tool' | 'waiting' | 'queued' | 'paused'; label: string; since: string }
  /** For suspended runs: what they wait on. */
  waitingOn?: { type: 'children' | 'person' | 'container' | 'timer' | 'delivery'; label: string; refs?: ApiRef[] }
  tokens: TokenTotals
  checklist?: { done: number; total: number }
  /** The latest tool calls, newest last. */
  recentTools: { name: string; isError?: boolean; at: string }[]
  /** Model output streamed so far in the current step. */
  streaming?: { content: string; reasoning: string }
}

export interface NowSnapshot {
  items: NowItem[]
  /** Global pause (kill switch). */
  paused: boolean
  counts: Record<RunState, number>
}

// ─── Events, triggers, subscriptions ────────────────────────────────────────

/** Which routing rule delivered an event (see docs/execution.md#routing). */
export type RoutingRule = 'session_tag' | 'subscription' | 'employee_tag' | 'trigger' | 'watch' | 'fallback'

/** What an event is about, in the outside system or the harness. */
export interface EventSubject {
  /** e.g. `linear`, `slack`, `chat`, `github`, `session`. */
  system: string
  /** The thing's id in that system, e.g. `PAY-123` or a thread id. */
  ref: string
  title?: string
  /** `GET /api/subscriptions`, for links: a harness thread's channel (`mp:msg_…`). */
  channelId?: string
  /** The GitLab instance a `gitlab:` subject is on, e.g. `https://gitlab.com`. */
  baseUrl?: string
  /** The project of a `local-git:<slug>/<branch>` subject. */
  projectId?: string
  /** A `slack:<channel>/<ts>` subject's channel name, without the `#`. */
  channelName?: string
}

/** `GET /api/subjects/permalink`: where a Slack thread opens. */
export interface SubjectPermalink {
  /** The thread's permalink, or `https://slack.com/app_redirect?channel=<C>` (the channel) when Slack can't say. */
  url: string
  /** Whether `url` is the thread's own permalink. */
  permalink: boolean
  /** The thread is in a DM or a group DM: Slack opens it only for that conversation's members. */
  conversation?: 'dm' | 'group_dm'
}

/** Kind `event`: an input from outside or a lifecycle event, stored before anything acts on it. */
export interface EventData extends Record<string, unknown> {
  /** e.g. `mcp:linear`, `mcp:slack`, `chat`, `timer`, `ui`, `git`, `run`, `webhook`. */
  source: string
  /** e.g. `task.assigned`, `message.posted`, `run.completed`. */
  type: string
  dedupeKey: string
  subject?: EventSubject
  /** The contact who caused it, if known. */
  actorId?: string
  /** Raw content, untrusted. */
  payload: Json
  receivedAt: string
  /** False until the router handled it. */
  routed: boolean
  /**
   * The rules that matched. Empty after routing means nothing matched: it went to a
   * router session (`deliveries` > 0) or nowhere at all (`deliveries` = 0).
   */
  matched?: RoutingRule[]
  /**
   * Number of sessions it was delivered to, once routed. 0 means it went nowhere,
   * e.g. a session's own message, which the router never delivers back to it.
   */
  deliveries?: number
  /** In event lists (`GET /api/events`, `/api/events/groups`, `/api/events/:id`): who caused it. */
  who?: EventActor
  /** In event lists: the sessions it was delivered to, with their employees. */
  handledBy?: EventHandler[]
}
export type ApiEvent = ApiRecord<EventData>

/** Kind `delivery`: an event handed to one session. */
export interface DeliveryData extends Record<string, unknown> {
  eventId: string
  sessionId: string
  rule: RoutingRule
  triggerId?: string
  subscriptionId?: string
  expectedToAct: boolean
  /** The run it started, or the run whose inbox it went into. */
  runId?: string
  inbox: boolean
  /** The router's own reason, finer than `rule` (e.g. `member` or `thread_participant`). */
  reason?: string
  /** What the delivery did: `started`, `inbox`, `woke`, `skipped`… */
  outcome?: string
  /** Why it was skipped. */
  skipped?: string
}
export type Delivery = ApiRecord<DeliveryData>

/** `GET /api/events/:id`. */
export interface EventDetail {
  event: ApiEvent
  deliveries: Delivery[]
  runs: Run[]
  /** The sessions, triggers and subscriptions its routing names (servers before the Events page redesign leave it out). */
  names?: EventNames
}

/** Kind `trigger`: routes new events of a source and type into a context. */
export interface TriggerData extends Record<string, unknown> {
  name: string
  employeeId: string
  source: string
  type: string
  /** Field filters on the event, e.g. `{ "subject.system": "linear", "payload.team": "PAY" }`. */
  filters?: Record<string, Json>
  /** The context (session) that handles matching events. */
  contextId: string
  /** Forks the context per event instead of running in it (procedure contexts). */
  fork?: boolean
  mode?: RunMode
  enabled: boolean
}
export type Trigger = ApiRecord<TriggerData>

/** `GET /api/triggers`: a trigger with its statistics. */
export interface TriggerStats {
  trigger: Trigger
  context: { id: string; title: string; slug: string } | null
  employee: EmployeeSummary
  fires: number
  lastFiredAt: string | null
  /** The latest events it matched, newest first. */
  recentEvents: {
    id: string
    type: string
    subject?: EventSubject
    receivedAt: string /** The event's text, shortened. */
    text?: string
  }[]
}

/** Kind `subscription`: delivers events about one thing straight to a session. */
export interface SubscriptionData extends Record<string, unknown> {
  sessionId: string
  subject: EventSubject
  /** Expected to act on untagged events. */
  primary: boolean
  active: boolean
  fires?: number
  /** The subscribed session's title, in lists of subscriptions. */
  sessionTitle?: string
}
export type Subscription = ApiRecord<SubscriptionData>

// ─── Lineage ────────────────────────────────────────────────────────────────

export type LineageNodeType = 'event' | 'trigger' | 'subscription' | 'delivery' | 'session' | 'run'

export interface LineageNode {
  id: string
  type: LineageNodeType
  label: string
  /** Secondary text, e.g. `mcp:linear · task.assigned` or a slug. */
  detail?: string
  /** Run state, or session status. */
  status?: RunState | SessionStatus
  at?: string
}

export type LineageEdgeType =
  /** event → delivery, and trigger / subscription → delivery: what matched the event */
  | 'matched'
  /** delivery → the run it started or fed (its inbox), or the session when no run was involved */
  | 'delivered'
  /** run → session it forked */
  | 'forked'
  /** run → loop child session */
  | 'looped'
  /** run → event it emitted (e.g. run.completed, which may wake a parent) */
  | 'emitted'
  /** session → one of its runs */
  | 'ran'

export interface LineageEdge {
  from: string
  to: string
  type: LineageEdgeType
}

/**
 * `GET /api/lineage/:id`: the graph around one event, session or run.
 * Each delivery is its own node (labelled with its trigger or subscription),
 * so a trigger that fired many times doesn't merge unrelated chains:
 * event → delivery ← trigger, delivery → run ← session, run → forked session,
 * run → emitted event.
 * `upstream` edges lead to the focus (its origins), `downstream` edges lead
 * away from it (everything it caused). Both are directed from cause to effect.
 */
export interface LineageGraph {
  focus: string
  nodes: LineageNode[]
  edges: LineageEdge[]
}

// ─── Chat ───────────────────────────────────────────────────────────────────

export interface ChatMember {
  type: 'employee' | 'session' | 'person'
  id: string
  /** Display name, e.g. `Billing Bot`, `@billing-bot#pay-123-refund`, `Ana`. */
  label: string
  /** Set for a local agent (a contact of kind `agent`): whether it is connected now. */
  online?: boolean
  /** A local agent: the name of the person it acts for. */
  agentFor?: string
}

/** Kind `channel`. DMs are channels with `dm: true`. */
export interface ChannelData extends Record<string, unknown> {
  name: string
  topic?: string
  dm?: boolean
  archived: boolean
  /** The context a new top-level message is routed to (through a trigger). */
  contextId?: string
  createdBy: ApiActor
  members: ChatMember[]
}
export type Channel = ApiRecord<ChannelData>

/** A tag in a message: who is expected to act. */
export interface ChatTag {
  type: 'employee' | 'session' | 'person'
  id: string
  /** As written, e.g. `@billing-bot#pay-123-refund`. */
  text: string
}

/** Kind `message`. */
export interface MessageData extends Record<string, unknown> {
  channelId: string
  /** Id of the thread's root message; null for a top-level message. */
  threadId: string | null
  /**
   * Who wrote it. A session of an employee is `session` with `@employee#slug` as its name, except
   * the employee's router context, which is internal: its messages are the employee's, with its `handle`.
   * A local agent (connected over MCP) is a `person` with `agentFor`: the name of the person it acts for.
   */
  author: { type: 'employee' | 'session' | 'person'; id: string; name: string; handle?: string; agentFor?: string }
  /** Markdown. May contain `[[kind:id]]` links and tags. */
  text: string
  tags: ChatTag[]
  /** Records mentioned by id. */
  mentions: ApiRef[]
  /** For top-level messages: the thread summary. */
  replyCount?: number
  lastReplyAt?: string
  /** The session handling the thread, if any. */
  sessionId?: string
  /** When the author last edited it. */
  editedAt?: string
  /** Deleted by its author: the text is empty and a placeholder stays in the thread. */
  deleted?: boolean
  /** Emoji → who reacted with it (`contact`, `session` or `employee` refs). */
  reactions?: Record<string, ApiRef[]>
  /** Files and images attached to it; fetch one from `GET /api/chat/attachments/:id`. */
  attachments?: ChatAttachment[]
}
export type Message = ApiRecord<MessageData>

/** `GET /api/chat/channels`: a channel with unread and activity facts. */
export interface ChannelSummary {
  channel: Channel
  lastMessageAt: string | null
  messages: number
}

/** `GET /api/chat/unread`: unread state of one channel for the current person. */
export interface ChannelUnread {
  channelId: string
  /** Messages (top-level and replies) by others since the read marker. */
  unread: number
  /** Of those, messages that tag you. */
  mentions: number
  lastReadAt: string | null
}

/** One hit of `GET /api/chat/search`. */
export interface ChatSearchResult {
  message: Message
  channel: { id: string; name: string; dm: boolean }
  /** The thread it's in (its root's id; the message's own id for a top-level message). */
  threadId: string
}

/**
 * What a signed-in person may do: `viewer` reads, `member` also chats, steers
 * its own work and edits knowledge, `admin` also manages secrets, employees,
 * limits, triggers, the kill switch, others' tokens and sign-in links. Stored
 * on the contact as `access` (missing means viewer).
 */
export type Access = 'viewer' | 'member' | 'admin'

/**
 * A person without an access who signed in with Slack: they open only what was shared with them (or with the
 * whole company) and their own DMs with employees (docs/spec.md "Guests"). Never stored on a contact.
 */
export type Guest = 'guest'

/** `GET /api/me`: who is signed in. */
export interface Me {
  contactId: string
  name: string
  access: Access | Guest
  email?: string
  /** How this request was authenticated: the web session cookie, or a bearer token. */
  via: 'session' | 'token'
  /** The deployment's network defaults, for the employee network control. Absent from older servers. */
  deployment?: DeploymentNetwork
}

/**
 * What applies to an employee with no network setting of its own (`DEFAULT_NETWORK`), and whether direct
 * networks are on (`DOCKER_DIRECT_NETWORK`; off, a direct setting means no network).
 */
export interface DeploymentNetwork {
  defaultNetwork: 'direct' | 'project' | 'none'
  directNetwork: boolean
  /** The deployment's GitLab (`GITLAB_BASE_URL`, default https://gitlab.com), for links to repositories and people. */
  gitlabBaseUrl?: string
  /** The deployment's GitHub (`GITHUB_BASE_URL`, default https://github.com), for links to repositories and people. */
  githubBaseUrl?: string
}

/** `GET /api/auth/config` (public): what the login page offers. */
export interface AuthConfig {
  /** Sign-in with the identity provider is configured (`/auth/oidc/start`). */
  oidc: boolean
  /** Only accounts of a Google Workspace domain may sign in with it: the first one (see hostedDomains). */
  hostedDomain?: string
  /** All the Workspace domains whose accounts may sign in with it. */
  hostedDomains?: string[]
  /** "Sign in with Slack" is set up (`/auth/slack/start`). */
  slack?: boolean
}

/** A session shared with the signed-in person: for now, private work from their own DMs with an employee. */
export interface SharedSession {
  id: string
  title: string
  employeeId: string
  employeeName: string
  status: string
  updatedAt: string
}

/**
 * `GET /api/shared`: what was shared with the signed-in person, the home page of a guest. Live previews and
 * artifacts shared with them add their own lists here.
 */
export interface SharedWithMe {
  sessions: SharedSession[]
}

/** `POST /api/auth/links`: a one-time sign-in link to hand to someone (works once, for 15 minutes). */
export interface LoginLink {
  contactId: string
  url: string
  expiresAt: string
}

/**
 * `GET /api/sessions/:id/preview`: what the session's environment serves as live previews
 * (docs/spec.md "Live previews"). `ports` is empty when the session has no environment or it
 * exposes nothing.
 */
export interface SessionPreview {
  sessionId: string
  envId: string | null
  /** `none`: the session has no environment. `missing`: it was destroyed. */
  status: 'running' | 'stopped' | 'missing' | 'none'
  /** Ports the environment serves, e.g. a dev server on 5173. */
  ports: number[]
  /** The commit the environment's checkout is at, when known. */
  commit: { sha: string; subject?: string; repo?: string } | null
}

/**
 * `POST /api/previews/token`: a short-lived token (about 5 minutes) for one environment, one port
 * and the signed-in viewer. `url` opens the preview on its own origin and exchanges the token for
 * that origin's cookie: use it as the frame's `src`, or open it in a new tab.
 */
export interface PreviewToken {
  envId: string
  port: number
  token: string
  url: string
  /** The preview's origin, e.g. `https://mp-bot-fix-5173.preview.example.com`. */
  origin: string
  expiresAt: string
}

/** An API token's metadata (the token itself is shown only once, when it is created). */
export interface ApiToken {
  id: string
  contactId: string
  name?: string
  createdAt: string
  revoked: boolean
}

/** `POST /api/auth/tokens`: the new token, with the secret `token` shown this once. */
export interface CreatedApiToken extends ApiToken {
  token: string
}

/** `GET /api/chat/threads/:id`. */
export interface ChatThread {
  root: Message
  replies: Message[]
  /** Sessions subscribed to the thread. */
  sessions: { id: string; slug: string; title: string; employee: EmployeeSummary }[]
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

/**
 * `GET /api/inbox`: things that need a person. The same items arrive live on `person:<contactId>`
 * (topic `inbox.item`) as they happen.
 */
export interface InboxItem {
  id: string
  /**
   * `reply`: someone answered in a thread you're in. `dm`: a message in a DM you're in. `alert`: an
   * alert in `#alerts` that tags you. `waiting`: a run you asked for waits on a reply. `approval`: a
   * proposal waiting for an admin (admins only). `housekeeping`: an employee's latest review found something
   * (admins only; at `/employees/<employee>#housekeeping`). `setup`: the first-run checklist isn't done (admins
   * only, until they dismiss it; at `/now`).
   */
  type:
    | 'mention'
    | 'reply'
    | 'dm'
    | 'alert'
    | 'approval'
    | 'paused_run'
    | 'waiting'
    | 'review'
    | 'limit'
    | 'housekeeping'
    | 'setup'
  title: string
  /** One line of context. */
  detail?: string
  at: string
  read: boolean
  sessionId?: string
  runId?: string
  channelId?: string
  threadId?: string
  employee?: EmployeeSummary
  /** Who wrote it, for chat items. */
  author?: MessageData['author']
  /** Where it happened, for chat items: the channel's name, and whether it is a DM. */
  channel?: { id: string; name: string; dm: boolean }
  /** For `approval` items: the proposal to review (admins), at `/proposals/<id>`. */
  proposalId?: string
  /** For `housekeeping` items: the review run. */
  housekeepingRunId?: string
}

// ─── Usage ──────────────────────────────────────────────────────────────────

/** Kind `usage`: one model call. */
export interface UsageData extends Record<string, unknown> {
  runId: string
  sessionId: string
  rootSessionId: string
  employeeId: string
  projectId?: string
  requesterId?: string
  templateId?: string
  model: string
  /** The tool call that followed, if the step is attributed to a tool. */
  tool?: string
  input: number
  output: number
  cached: number
  reasoning?: number
  cost: number
  at: string
}

export type UsageGroupBy =
  | 'employee'
  | 'model'
  | 'session'
  | 'tree'
  | 'project'
  | 'contact'
  | 'template'
  | 'tool'
  | 'day'
  | 'hour'

/** Filters shared by the usage endpoints. All optional. */
export interface UsageFilter {
  /** One run's model calls. */
  runId?: string
  employeeId?: string
  sessionId?: string
  rootSessionId?: string
  projectId?: string
  requesterId?: string
  templateId?: string
  model?: string
  /** ISO timestamp, inclusive. */
  since?: string
  /** ISO timestamp, exclusive. */
  until?: string
}

export interface UsageRow extends TokenTotals {
  key: string
  label: string
}

/** `GET /api/usage/breakdown`: rows sorted by total tokens, largest first (time groupings: oldest first). */
export interface UsageBreakdown {
  groupBy: UsageGroupBy
  rows: UsageRow[]
}

/** `GET /api/usage/series`: token use over time, optionally split by a dimension. */
export interface UsageSeries {
  interval: 'hour' | 'day'
  splitBy?: UsageGroupBy
  /** Series keys and labels, in legend order. */
  keys: { key: string; label: string }[]
  /** One point per bucket: `{ t, [key]: tokens }`. */
  points: ({ t: string } & Record<string, number | string>)[]
}

// ─── Files ──────────────────────────────────────────────────────────────────

export interface FileEntry {
  /** Absolute within the employee's filesystem, e.g. `/notes/pay-123.md`. */
  path: string
  name: string
  type: 'file' | 'dir'
  size: number
  updatedAt: string
  /** Files: changes with every write (the file's `version`). Use it to key `fileUrl` (cached until it changes). */
  version?: number
  /** For entries under `/shared`. */
  shared?: { ownerEmployeeId: string; permission: 'read' | 'write' }
  /** Files under `/tmp`: when the file expires and is deleted (ISO time). */
  expiresAt?: string
}

/** How a file's `content` is carried: text as is, anything else (binary) as base64. */
export type FileEncoding = 'utf8' | 'base64'

/** The largest file `PUT /api/files/:employeeId/content` accepts, in bytes (after decoding): 10 MB. */
export const FILE_WRITE_MAX_BYTES = 10 * 1024 * 1024

export interface FileContent {
  path: string
  /** Text when `encoding` is `utf8`, else the bytes as base64. */
  content: string
  /** Absent from older servers: treat as `utf8`. */
  encoding?: FileEncoding
  /** In bytes. */
  size?: number
  /**
   * The type sniffed from the bytes (`image/png`, `image/jpeg`, `image/gif`, `image/webp` by their magic
   * bytes; text typed by its extension; else `application/octet-stream`), never a claimed one. Absent from older servers.
   */
  mime?: string
  /** Pixels, for the image types above when their header says. */
  width?: number
  height?: number
  version: number
  updatedAt: string
  /** Files under `/tmp`: when the file expires and is deleted (ISO time). */
  expiresAt?: string
}

export interface WriteFileOptions {
  /** How `content` is encoded. Default `utf8`; use `base64` for binary (uploaded) files. */
  encoding?: FileEncoding
}

// ─── Secrets ────────────────────────────────────────────────────────────────

export interface SecretScope {
  type: 'global' | 'employee' | 'project' | 'tool'
  /** Employee, project or tool id; absent for `global`. */
  id?: string
}

/** A secret without its value. Values can be written but never read back. */
export interface SecretInfo {
  name: string
  scope: SecretScope
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
  uses?: number
}

/**
 * A key someone pasted into a message, taken out of it and saved as a secret (docs/spec.md "Keys pasted into
 * messages"). Never its value. `pending`: usable only on the sender's behalf; `kept`: an employee secret.
 */
export interface CapturedSecretInfo {
  id: string
  name: string
  status: 'pending' | 'kept' | 'deleted'
  /** The employee it was sent to; null when it came with none (harness chat): any employee working for the sender. */
  employeeId: string | null
  employeeName?: string
  /** Who sent it; null when unknown. */
  contactId: string | null
  contactName?: string
  /** What it looked like: `openai`, `anthropic`, `github`, `generic`… */
  detected: string
  /** Where it came in: `integration:slack`, `chat`… */
  source: string
  /** Posted where others could read it: it should be rotated. */
  shared: boolean
  createdAt: string
  keptAs?: string
  keptFor?: string
  decidedAt?: string
}

// ─── Control and health ─────────────────────────────────────────────────────

export interface ControlState {
  /** The global pause flag (kill switch). */
  paused: boolean
  pausedAt?: string
  pausedBy?: ApiActor
}

export interface Health {
  ok: boolean
  /** For `/readyz`: individual checks, e.g. `{ database: true, queue: true, migrations: true }`. */
  checks?: Record<string, boolean>
  version?: string
}
