import type { KindSchema } from '@mp/core'
import type { Ref } from '@mp/store'

/** An identity in one connected system, e.g. `{ system: 'slack', id: 'U123' }`. The harness's own is `{ system: 'mp', id: 'ana' }`. */
export interface Handle {
  system: string
  id: string
}

/** The harness's own handle system: `@name` tags in harness chat resolve through it. */
export const MP_SYSTEM = 'mp'

export const contactSchema: KindSchema = {
  kind: 'contact',
  prefix: 'con',
  description: 'A person or an AI employee in the company directory.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true, description: 'Display name.' },
    {
      name: 'kind',
      type: 'enum',
      values: ['person', 'ai', 'agent'],
      required: true,
      description: 'A person, an AI employee, or a local AI agent that joined chat over MCP on behalf of a person.',
    },
    {
      name: 'handles',
      type: 'list',
      description: 'Identity in each connected system, e.g. {slack, U123}.',
      of: {
        type: 'object',
        fields: [
          { name: 'system', type: 'string', required: true },
          { name: 'id', type: 'string', required: true },
        ],
      },
    },
    { name: 'email', type: 'string' },
    { name: 'role', type: 'string', description: 'Job title.' },
    { name: 'team', type: 'string' },
    { name: 'manager', type: 'ref', ref: 'contact' },
    { name: 'permissions', type: 'string', description: 'What this contact may ask for, in plain words.' },
    {
      name: 'bio',
      type: 'text',
      description:
        'Who they are and how to work with them, in plain words. Employees see it when this person asks for something.',
    },
    { name: 'status', type: 'enum', values: ['active', 'left'] },
    {
      name: 'learned',
      type: 'list',
      description:
        'Where role, team, manager and bio notes came from when an AI employee learned them (directory.update_contact): who, when, from what.',
      of: {
        type: 'object',
        fields: [
          { name: 'field', type: 'enum', values: ['role', 'team', 'manager', 'bio'], required: true },
          { name: 'value', type: 'string', required: true },
          { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
          { name: 'source', type: 'string', required: true },
          { name: 'at', type: 'timestamp', required: true },
          { name: 'line', type: 'string', description: 'For a bio note: the line appended to the bio.' },
          { name: 'acceptedBy', type: 'ref', ref: 'contact', description: 'Who accepted it, when it was a suggestion.' },
          { name: 'acceptedAt', type: 'timestamp' },
        ],
      },
    },
  ],
}

/** Contact fields an AI employee may learn (directory.update_contact). Bio notes are appended, not set. */
export const LEARNABLE_FIELDS = ['role', 'team', 'manager'] as const
export type LearnableField = (typeof LEARNABLE_FIELDS)[number]

/** Where a contact field (or a bio note) came from, when an AI employee learned it. */
export interface LearnedFact {
  field: LearnableField | 'bio'
  value: string
  employeeId: string
  /** Where it was learned: a message, thread, ticket or event reference, or a one-line quote. */
  source: string
  at: string
  /** For a bio note: the exact line appended to the bio. */
  line?: string
  /** Set when the value came from an accepted suggestion. */
  acceptedBy?: string
  acceptedAt?: string
}

export interface ContactData extends Record<string, unknown> {
  name: string
  kind: 'person' | 'ai' | 'agent'
  handles?: Handle[]
  email?: string
  role?: string
  team?: string
  manager?: string
  permissions?: string
  bio?: string
  status?: 'active' | 'left'
  learned?: LearnedFact[]
}

/**
 * A change an AI employee proposed to a contact field that already had a value. An admin or the
 * person themself accepts it (the value is applied) or rejects it. One per employee, contact,
 * field and proposed value (its record key), so saying it again updates it instead of adding one.
 */
export const contactSuggestionSchema: KindSchema = {
  kind: 'contact_suggestion',
  prefix: 'csg',
  description: 'A proposed change to a contact field that already has a value, waiting for an admin or the person to decide.',
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'field', type: 'enum', values: ['role', 'team', 'manager'], required: true },
    { name: 'current', type: 'string', description: 'The value when it was (last) suggested.' },
    { name: 'proposed', type: 'string', required: true },
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'source', type: 'string', required: true },
    { name: 'status', type: 'enum', values: ['pending', 'accepted', 'rejected'], required: true },
    { name: 'times', type: 'number', description: 'How many times the employee suggested it.' },
    { name: 'suggestedAt', type: 'timestamp', required: true, description: 'When it was last suggested.' },
    { name: 'decidedBy', type: 'ref', ref: 'contact' },
    { name: 'decidedAt', type: 'timestamp' },
  ],
}

export interface ContactSuggestionData extends Record<string, unknown> {
  contactId: string
  field: LearnableField
  current?: string
  proposed: string
  employeeId: string
  source: string
  status: 'pending' | 'accepted' | 'rejected'
  times?: number
  suggestedAt: string
  decidedBy?: string
  decidedAt?: string
}

export const employeeSchema: KindSchema = {
  kind: 'employee',
  prefix: 'emp',
  description: 'An AI employee: an isolated workspace with its own identity, personality, scope and tools.',
  titleField: 'name',
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true, description: "The employee's own contact (kind ai)." },
    { name: 'name', type: 'string', required: true },
    { name: 'personality', type: 'text', description: 'A few quirks, in plain words. Shapes tone only.' },
    { name: 'instructions', type: 'text', description: 'Standing instructions for every session of this employee.' },
    {
      name: 'scope',
      type: 'object',
      description: 'The slice of the company this employee is responsible for.',
      fields: [
        { name: 'projects', type: 'list', of: { type: 'ref', ref: 'project' } },
        { name: 'teams', type: 'list', of: { type: 'string' } },
        { name: 'procedures', type: 'list', of: { type: 'ref', ref: 'procedure' } },
      ],
    },
    { name: 'toolAllow', type: 'list', of: { type: 'string' }, description: 'Tool name patterns this employee may use.' },
    { name: 'toolDeny', type: 'list', of: { type: 'string' }, description: 'Tool name patterns this employee may never use.' },
    { name: 'model', type: 'string' },
    {
      name: 'network',
      type: 'json',
      description:
        "Where this employee's environments and sandbox may connect: 'none', 'project' (the project's egress allowlist, through the egress proxy), { allow: [hosts] } (its own list through the proxy; with a project, only hosts both allow; ['*'] allows any public host), or 'direct' (a real network with no proxy, no allowlist and no log, for trusted employees). Unset: the deployment's DEFAULT_NETWORK (direct unless set).",
    },
    {
      name: 'git',
      type: 'object',
      fields: [
        { name: 'name', type: 'string' },
        { name: 'email', type: 'string' },
        { name: 'branchPrefix', type: 'string' },
      ],
    },
    {
      name: 'watch',
      type: 'list',
      description:
        'Channels this employee reads without being asked: a message there that nobody else picked up goes to its router, which decides whether to get involved.',
      of: {
        type: 'object',
        fields: [
          { name: 'source', type: 'enum', values: ['slack', 'chat'], required: true },
          { name: 'channel', type: 'string', required: true, description: 'The channel id, or its name (without #).' },
          { name: 'when', type: 'text', description: 'When to get involved there, in plain words.' },
        ],
      },
    },
    {
      name: 'ackReaction',
      type: 'boolean',
      description: 'React 👀 to a Slack message as soon as it sets this employee to work (default on).',
    },
    {
      name: 'outsiderDms',
      type: 'boolean',
      description:
        "Whether people outside the company (Slack guests, people from other organisations) may message it directly (default off: their DMs don't reach it).",
    },
    {
      name: 'slackWelcome',
      type: 'boolean',
      description:
        'Send a short how-to (what it does, how to ask, that it is an AI) the first time a person writes to it in Slack (default on).',
    },
    {
      name: 'slackWelcomeText',
      type: 'text',
      description: "The welcome's opening, in its own words (the how-to follows). Empty: a default from its name and title.",
    },
    {
      name: 'askExamples',
      type: 'list',
      of: { type: 'string' },
      description: 'Things people may ask it, shown on its Slack Home tab, in its welcome and in /<handle> help.',
    },
    {
      name: 'envSecrets',
      type: 'list',
      of: { type: 'string' },
      description:
        "Secrets (by name, e.g. NPM_TOKEN) this employee may put into its environments with env.up secrets. Set by admins; the integrations' own credentials are never allowed.",
    },
    { name: 'routerSessionId', type: 'ref', ref: 'session' },
    { name: 'limits', type: 'json' },
    { name: 'taskSystem', type: 'json', description: 'How real forks become tasks, e.g. {server, createTool, ...}.' },
    { name: 'notify', type: 'json' },
  ],
}

export interface EmployeeScope {
  projects?: string[]
  teams?: string[]
  procedures?: string[]
}

/**
 * An employee's network: `none` (never any), `project` (the default: the session's project allowlist),
 * its own hostname allowlist (both through the egress proxy, see `EnvSpec.egress` in `@mp/containers`),
 * or `direct`: a real network with no proxy, no allowlist and nothing logged (see `EnvSpec.direct`).
 */
export type EmployeeNetwork = 'none' | 'project' | 'direct' | { allow: string[] }

/** Why a network setting is unusable, or null when it's fine. Entries are checked where they're used. */
export function invalidNetwork(v: unknown): string | null {
  if (v === undefined || v === 'none' || v === 'project' || v === 'direct') return null
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const allow = (v as { allow?: unknown }).allow
    if (Object.keys(v).length === 1 && Array.isArray(allow) && allow.every((e) => typeof e === 'string' && e.trim())) return null
  }
  return "network must be 'none', 'project', 'direct' or { allow: [hosts] }"
}

/**
 * A channel an employee watches: Slack (its own app must be in the channel) or harness chat. `channel` is
 * the channel's id or its name; `when` says when it is worth getting involved.
 */
export interface WatchedChannel {
  source: 'slack' | 'chat'
  channel: string
  when?: string
}

/** Whether a watched channel is the one a message was posted in (by id, or by name ignoring case and a leading #). */
export function watchesChannel(w: WatchedChannel, where: { source: 'slack' | 'chat'; id: string; name?: string }): boolean {
  if (w.source !== where.source) return false
  const want = w.channel.trim().replace(/^#/, '')
  if (!want) return false
  return want === where.id || (!!where.name && want.toLowerCase() === where.name.replace(/^#/, '').toLowerCase())
}

export interface EmployeeData extends Record<string, unknown> {
  contactId: string
  name: string
  personality?: string
  instructions?: string
  scope?: EmployeeScope
  toolAllow?: string[]
  toolDeny?: string[]
  model?: string
  network?: EmployeeNetwork
  git?: { name?: string; email?: string; branchPrefix?: string }
  watch?: WatchedChannel[]
  /** React 👀 to a Slack message that sets it to work. Unset: on. */
  ackReaction?: boolean
  /** Outsiders (Slack guests, other organisations) may DM it. Unset: no. */
  outsiderDms?: boolean
  /** Welcome people the first time they write in Slack. Unset: on. */
  slackWelcome?: boolean
  /** The welcome's opening, in its own words. */
  slackWelcomeText?: string
  /** Things people may ask it (Slack Home tab, welcome, help). */
  askExamples?: string[]
  envSecrets?: string[]
  routerSessionId?: string
  limits?: unknown
  taskSystem?: unknown
  notify?: unknown
}

export const projectSchema: KindSchema = {
  kind: 'project',
  prefix: 'pro',
  description: "A company project. Owner and members are links from contacts (see the directory's project roles).",
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'aliases', type: 'list', of: { type: 'string' }, description: 'Other names people use for it.' },
    { name: 'description', type: 'text', description: 'One paragraph.' },
    { name: 'status', type: 'enum', values: ['active', 'maintenance', 'sunset'] },
    {
      name: 'repositories',
      type: 'list',
      of: {
        type: 'object',
        fields: [
          { name: 'url', type: 'string', required: true },
          { name: 'httpUrl', type: 'string', description: 'The https URL of the same repository, when url is ssh.' },
          { name: 'defaultBranch', type: 'string' },
          { name: 'path', type: 'string' },
          {
            name: 'previousUrl',
            type: 'string',
            description: "The repository's earlier url, e.g. its local repository (local:<slug>) before a remote was attached.",
          },
        ],
      },
    },
    {
      name: 'branchPattern',
      type: 'string',
      description:
        "How employees name their branches in its repositories: {employee} and {slug} (the session's), e.g. mp-{employee}_{slug} for CI that tags docker images with the branch. {employee} comes first, followed by /, _, . or - (feature/{employee}-{slug} for CI that makes hostnames from branches); unset: mp/{employee}/{slug}.",
    },
    {
      name: 'envProfile',
      type: 'string',
      description:
        "The environment profile its work runs in by default (env.up), e.g. 'analyst' for data work: one of the deployment's profiles.",
    },
    {
      name: 'egress',
      type: 'object',
      description:
        "Where the project's containers may connect, through the egress proxy: hostname globs with optional ports, e.g. registry.npmjs.org, *.github.com:443.",
      fields: [{ name: 'allow', type: 'list', required: true, of: { type: 'string' } }],
    },
    {
      name: 'links',
      type: 'list',
      description: 'Task boards, chat channels, other.',
      of: {
        type: 'object',
        fields: [
          { name: 'system', type: 'string' },
          { name: 'ref', type: 'string' },
        ],
      },
    },
  ],
}

export interface Repository {
  /** The remote git fetches and pushes (ssh when the employee pushes with its key). */
  url: string
  /** The same repository over https, when `url` is ssh. */
  httpUrl?: string
  defaultBranch?: string
  path?: string
  /** The earlier url, e.g. `local:<slug>` before a remote was attached (the local repository is kept). */
  previousUrl?: string
}

export interface ProjectData extends Record<string, unknown> {
  name: string
  aliases?: string[]
  description?: string
  status?: 'active' | 'maintenance' | 'sunset'
  repositories?: Repository[]
  /** Egress allowlist for the project's environments (see `EnvSpec.egress` in `@mp/containers`). */
  egress?: { allow: string[] }
  /** The environment profile its work runs in by default (env.up). */
  envProfile?: string
  /** How employees name branches in its repositories (`{employee}`, `{slug}`; `@mp/git` `invalidBranchPattern`). Unset: `mp/{employee}/{slug}`. */
  branchPattern?: string
  links?: { system?: string; ref?: string }[]
}

export const procedureSchema: KindSchema = {
  kind: 'procedure',
  prefix: 'prc',
  description: 'How something is done here: when it applies, who approves, and its steps.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'applies', type: 'string', required: true, description: 'When it applies, in plain words.' },
    { name: 'body', type: 'text', description: 'Steps and details, markdown.' },
    { name: 'ownerId', type: 'ref', ref: 'contact', description: "Who to ask when it's unclear or out of date." },
    {
      name: 'approvals',
      type: 'list',
      description: 'Who has to say yes: a contact or a role.',
      of: {
        type: 'object',
        fields: [
          { name: 'contactId', type: 'ref', ref: 'contact' },
          { name: 'role', type: 'string' },
          { name: 'step', type: 'string', description: 'At which step, e.g. "before issuing the refund".' },
        ],
      },
    },
    { name: 'contextSessionId', type: 'ref', ref: 'session', description: 'The procedure context.' },
    {
      name: 'checklist',
      type: 'list',
      of: {
        type: 'object',
        fields: [
          { name: 'text', type: 'string', required: true },
          { name: 'required', type: 'boolean' },
          { name: 'review', type: 'boolean' },
        ],
      },
    },
    { name: 'skills', type: 'list', of: { type: 'string' }, description: 'Names of skills its steps use.' },
    {
      name: 'projectIds',
      type: 'list',
      of: { type: 'ref', ref: 'project' },
      description: 'Projects it applies to (empty: all).',
    },
    { name: 'archived', type: 'boolean', description: 'Archived: not found, not run, its triggers off.' },
  ],
}

export interface ChecklistItem {
  text: string
  required?: boolean
  review?: boolean
}

export interface ProcedureData extends Record<string, unknown> {
  name: string
  applies: string
  body?: string
  ownerId?: string
  /** Who has to say yes (a contact or a role), and at which step. */
  approvals?: { contactId?: string; role?: string; step?: string }[]
  contextSessionId?: string
  checklist?: ChecklistItem[]
  skills?: string[]
  projectIds?: string[]
  /** Archived procedures are not found or run, and their triggers are off. */
  archived?: boolean
}

/**
 * Common roles on contact -> project links. Any other string is allowed too. `lead` is the person in
 * charge, who answers decisions and clarifications about the project: always a person, never an AI.
 */
export const ProjectRoles = {
  lead: 'lead',
  owner: 'owner',
  backup: 'backup',
  member: 'member',
  reviewer: 'reviewer',
  stakeholder: 'stakeholder',
} as const

/** Roles only a person (a contact of kind `person`) may hold on a project. */
export const PERSON_ONLY_ROLES: readonly string[] = [ProjectRoles.lead]

/** Why a contact can't hold a role on a project, or null when it can (`lead` is for people only). */
export function projectRoleProblem(contact: { data: { kind?: string; name?: string } }, role: string): string | null {
  if (!PERSON_ONLY_ROLES.includes(role)) return null
  if ((contact.data.kind ?? 'person') === 'person') return null
  return `${contact.data.name ?? 'that contact'} is an AI, and a project's ${role} must be a person: make a person the ${role}`
}

/** Role of the link from an employee to its own contact. */
export const IDENTITY = 'identity'
/** Role of the links from a procedure to the projects in its `projectIds`. */
export const APPLIES_TO = 'applies_to'

export const contactRef = (id: string): Ref => ({ kind: 'contact', id })
export const projectRef = (id: string): Ref => ({ kind: 'project', id })

export const directorySchemas: KindSchema[] = [
  contactSchema,
  employeeSchema,
  projectSchema,
  procedureSchema,
  contactSuggestionSchema,
]
