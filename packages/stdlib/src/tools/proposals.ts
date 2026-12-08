import { DeniedError, NotFoundError, ValidationError, type Json } from '@mp/core'
import type { Employee } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import type { ToolContext } from '@mp/tools'
import {
  BASIC_TOOLS,
  EMPLOYEE_CHANGE,
  EMPLOYEE_NEW,
  PROPOSAL_APPROVED,
  PROPOSAL_KIND,
  PROPOSAL_REJECTED,
  capEmployeeSetup,
  describeEmployeeSetup,
  parseEmployeeSetup,
  proposalSchema,
  type EmployeeSetup,
  type Grantor,
  type ProposalData,
  type SetupMode,
} from '../proposals.ts'
import { Roles, fail, line, ok, str, type Kit } from '../kit.ts'
import { scheduleService } from '../schedules.ts'

type Proposal = StoredRecord<ProposalData>

const setupProps = {
  role: { type: 'string', description: 'Its job title, e.g. "Goal coach".' },
  description: { type: 'string', description: 'What it does, one paragraph in plain words.' },
  personality: { type: 'string', description: 'A few quirks of tone, in plain words. Tone only.' },
  instructions: {
    type: 'string',
    description:
      'Standing instructions for every session of the employee, written to it ("you…"): its job, what it remembers, when it acts.',
  },
  model: { type: 'string', description: 'A model name. Leave out for the deployment default (only an admin may pick one).' },
  toolAllow: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Tool names or patterns it may use, e.g. ["chat.*", "memory.*", "schedule.*"]. Leave out for the basic set (chat, memory, schedules, documents, sessions; no code or integrations).',
  },
  toolDeny: { type: 'array', items: { type: 'string' }, description: 'Tool names or patterns it may never use.' },
  projects: { type: 'array', items: { type: 'string' }, description: 'Project ids it works on (directory.find_project).' },
  channels: {
    type: 'array',
    items: { type: 'string' },
    description: 'Harness chat channels it joins, by name or id. It always joins #general and its own #requests-<handle>.',
  },
  watch: {
    type: 'array',
    items: {
      type: 'object',
      properties: { source: { type: 'string', enum: ['slack', 'chat'] }, channel: { type: 'string' }, when: { type: 'string' } },
    },
    description: 'Channels it watches and when it gets involved there (admins only grant this).',
  },
  schedules: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        instruction: { type: 'string' },
        every: { type: 'string' },
        cron: { type: 'string' },
        at: { type: 'string' },
        timezone: { type: 'string' },
        channel: { type: 'string' },
      },
    },
    description:
      'Scheduled tasks it gets: { instruction (self-contained, who it is for), one of every ("monday at 09:00") | cron | at, timezone?, channel? (a harness chat channel to report in) }.',
  },
  limits: {
    type: 'object',
    properties: { maxTokensPerDay: { type: 'number' }, maxCostUsdPerDay: { type: 'number' } },
    description: 'Daily budgets (admins only grant this).',
  },
  integrations: {
    type: 'array',
    items: { type: 'string' },
    description: 'Integrations an admin has to connect for it, by name (slack, gitlab, linear…). Never tokens.',
  },
  summary: { type: 'string', description: 'The setup in plain words, as you showed it to the person.' },
}

/** The setup fields of a tool call's arguments: all but `employee` and `summary` (unknown ones are refused by the parser). */
const setupArgs = (a: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'employee' && k !== 'summary'))

/**
 * The employee-setup tools (docs/spec.md#proposals), an HR employee's or any assistant's that is given
 * them: reading employees without their secrets, and proposing new employees and changes for an admin
 * to approve. They are `optIn`: only an employee whose allow list names `employees.*` and `proposals.*`
 * has them, never one on `**`.
 */
export function registerProposalTools(kit: Kit): void {
  const { deps } = kit
  const { records, directory, chat, events } = deps
  if (!records.kinds.has(PROPOSAL_KIND)) records.kinds.define(proposalSchema)

  /** An employee by id or handle. */
  const findEmployee = async (ref: unknown): Promise<Employee> => {
    const v = str(ref)?.trim()
    if (!v) throw new ValidationError('employee is required: its id or @handle (employees.list)')
    const e = v.startsWith('emp_') ? await directory.employees.get(v) : await directory.employees.byHandle(v.replace(/^@/, ''))
    if (!e) throw new NotFoundError('employee', v)
    return e
  }

  /** Harness chat channels (not DMs, not archived) a member ref belongs to. */
  const channelsOf = async (kind: 'contact' | 'employee', id: string) => {
    const out: { id: string; name: string }[] = []
    for (const ch of await chat.listChannels({ archived: false })) {
      if (ch.data.dm) continue
      if ((await chat.members(ch.id)).some((m) => m.kind === kind && m.id === id)) out.push({ id: ch.id, name: ch.data.name })
    }
    return out
  }

  /** What an employee is now, for HR: no secrets, keys, tokens or router internals. */
  const employeeView = async (e: Employee, full: boolean): Promise<Record<string, Json>> => {
    const contact = await directory.contacts.get(e.data.contactId)
    const projects = await directory.projects.forContact(e.data.contactId)
    const base: Record<string, Json> = {
      id: e.id,
      name: e.data.name,
      handle: e.key ?? '',
      ...(contact?.data.role ? { role: contact.data.role } : {}),
      ...(contact?.data.bio ? { description: line(contact.data.bio, full ? 2000 : 200) } : {}),
      projects: projects.map((m) => ({ id: m.project.id, name: m.project.data.name })),
    }
    if (!full) return base
    const tasks = await scheduleService(deps).tasks.list({ employeeId: e.id })
    return {
      ...base,
      ...(e.data.personality ? { personality: e.data.personality } : {}),
      ...(e.data.instructions ? { instructions: e.data.instructions } : {}),
      ...(e.data.model ? { model: e.data.model } : {}),
      toolAllow: e.data.toolAllow ?? [],
      toolDeny: e.data.toolDeny ?? [],
      channels: (await channelsOf('employee', e.id)).map((c) => `#${c.name}`),
      watch: (e.data.watch ?? []).map((w) => ({ source: w.source, channel: w.channel, ...(w.when ? { when: w.when } : {}) })),
      schedules: tasks
        .filter((t) => t.data.kind === 'task' && !t.data.done)
        .slice(0, 50)
        .map((t) => ({ id: t.id, instruction: line(t.data.instruction, 300), enabled: t.data.enabled })),
    }
  }

  /** What the person who asked may grant. Viewers, people without access, AIs and unknown requesters can't ask. */
  const grantorFor = async (ctx: ToolContext): Promise<Grantor & { contactId: string }> => {
    if (!ctx.requesterId)
      throw new DeniedError(
        'a proposal needs a person who asked for it, and this work has none: ask them to message you directly',
      )
    const c = await directory.contacts.get(ctx.requesterId)
    if (!c) throw new DeniedError('the person who asked is not in the directory')
    if ((c.data.kind ?? 'person') !== 'person')
      throw new DeniedError('only a person can ask for a new employee or a change, not an AI')
    const access = c.data.access as string | undefined
    if (c.data.deactivatedAt || (access !== 'member' && access !== 'admin'))
      throw new DeniedError(
        `${c.data.name} can't ask for employees (they are ${access ?? 'a viewer'}): a member or an admin has to ask`,
      )
    return {
      contactId: c.id,
      access,
      projectIds: new Set((await directory.projects.forContact(c.id)).map((m) => m.project.id)),
      channelIds: new Set((await channelsOf('contact', c.id)).map((x) => x.id)),
    }
  }

  /** Channel names become ids; unknown channels are refused. */
  const channelIds = async (names: string[] | undefined): Promise<string[] | undefined> => {
    if (!names) return undefined
    const out: string[] = []
    for (const n of names) {
      const ch = (await chat.getChannel(n)) ?? (await chat.channelByName(n.replace(/^#/, '')))
      if (!ch || ch.data.dm || ch.data.archived) throw new ValidationError(`channel ${n} not found`)
      out.push(ch.id)
    }
    return [...new Set(out)]
  }

  /** Checks what has to exist: projects, schedule times, a free handle. */
  const checkSetup = async (setup: EmployeeSetup, mode: SetupMode) => {
    for (const p of setup.projects ?? [])
      if (!(await directory.projects.get(p))) throw new ValidationError(`project ${p} not found`)
    const svc = scheduleService(deps)
    for (const [i, s] of (setup.schedules ?? []).entries()) {
      const tz = s.timezone ?? (await svc.defaultTimezone())
      try {
        svc.resolveWhen(
          { ...(s.every ? { every: s.every } : {}), ...(s.cron ? { cron: s.cron } : {}), ...(s.at ? { at: s.at } : {}) },
          tz,
        )
      } catch (e) {
        throw new ValidationError(`schedules[${i}]: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (s.channel) {
        const ch = (await chat.getChannel(s.channel)) ?? (await chat.channelByName(s.channel.replace(/^#/, '')))
        if (!ch || ch.data.dm) throw new ValidationError(`schedules[${i}].channel ${s.channel} not found`)
      }
    }
    if (mode === 'new') {
      const handle = setup.handle ?? setup.name!
      if (await directory.employees.byHandle(handle)) throw new ValidationError(`@${handle} is taken: pick another handle`)
    }
  }

  const proposalView = (p: Proposal): Record<string, Json> => ({
    id: p.id,
    type: p.data.type,
    state: p.data.state,
    title: p.data.title,
    ...(p.data.target ? { target: p.data.target } : {}),
    ...(p.data.type.startsWith('employee.') ? { setup: describeEmployeeSetup(p.data.payload as EmployeeSetup) } : {}),
    held: p.data.held.map((h) => ({ field: h.field, value: h.value, reason: h.reason })),
    ...(p.data.note ? { note: p.data.note } : {}),
    ...(p.data.result ? { result: p.data.result } : {}),
    ...(p.data.decidedAt ? { decidedAt: p.data.decidedAt } : {}),
  })

  /** Creates the proposal (once per tool call), links it, and subscribes this session to its decision. */
  const propose = async (
    ctx: ToolContext,
    mode: SetupMode,
    a: Record<string, unknown>,
    target?: Employee,
  ): Promise<Record<string, Json>> => {
    const grantor = await grantorFor(ctx)
    const parsed = parseEmployeeSetup(setupArgs(a), mode)
    if (parsed.channels) parsed.channels = await channelIds(parsed.channels)
    // A new employee without tool lists gets the basic set, written out so the admin sees what it gets.
    if (mode === 'new' && !parsed.toolAllow) parsed.toolAllow = [...BASIC_TOOLS]
    if (mode === 'change' && !Object.keys(parsed).length) throw new ValidationError('nothing to change: give the fields to set')
    await checkSetup(parsed, mode)
    const { setup, held } = capEmployeeSetup(parsed, grantor, {
      toolNames: kit.registry.list().map((t) => t.name),
      ...(target
        ? {
            current: {
              toolAllow: target.data.toolAllow ?? [],
              toolDeny: target.data.toolDeny ?? [],
              ...(target.data.model ? { model: target.data.model } : {}),
            },
          }
        : {}),
    })
    const summary = str(a.summary)?.trim()
    const output = await kit.once(`employees.propose:${mode}`, ctx, async () => {
      const p = await records.create<ProposalData>(
        PROPOSAL_KIND,
        {
          type: mode === 'new' ? EMPLOYEE_NEW : EMPLOYEE_CHANGE,
          state: 'pending',
          title: mode === 'new' ? `New employee: ${setup.name}` : `Change to ${target!.data.name}`,
          ...(summary ? { summary: summary.slice(0, 4000) } : {}),
          payload: setup as Record<string, Json>,
          held,
          ...(target ? { target: { kind: 'employee', id: target.id } } : {}),
          proposedBy: { employeeId: ctx.employeeId, sessionId: ctx.sessionId, runId: ctx.runId },
          requesterId: grantor.contactId,
          requesterAccess: grantor.access,
        },
        { actor: kit.actor(ctx) },
      )
      const actor = kit.actor(ctx)
      await records.link(
        { kind: PROPOSAL_KIND, id: p.id },
        { kind: 'contact', id: grantor.contactId },
        Roles.requestedBy,
        {},
        { actor },
      )
      await records.link(
        { kind: PROPOSAL_KIND, id: p.id },
        { kind: 'session', id: ctx.sessionId },
        Roles.createdBy,
        {},
        { actor },
      )
      if (target)
        await records.link({ kind: PROPOSAL_KIND, id: p.id }, { kind: 'employee', id: target.id }, 'changes', {}, { actor })
      // The decision comes back to this session as an event (src/hr in the server).
      await events.subscriptions.subscribe(
        ctx.sessionId,
        { system: 'mp', id: p.id },
        { primary: true, types: [PROPOSAL_APPROVED, PROPOSAL_REJECTED], actor },
      )
      deps.logger.info('proposal created', { proposalId: p.id, type: p.data.type, employeeId: ctx.employeeId })
      return {
        ...proposalView(p),
        next: held.length
          ? 'An admin reviews it. What the person who asked may not grant is held: the admin may add it. You hear the decision in this session.'
          : 'An admin reviews it. You hear the decision in this session.',
      }
    })
    return output as Record<string, Json>
  }

  kit.tool(
    {
      name: 'employees.list',
      description:
        "The company's AI employees: id, name, @handle, role, a line on what each does, and their projects. Check it before proposing a new one, so you don't duplicate one.",
      effect: 'read',
      optIn: true,
    },
    async () => {
      const page = await directory.employees.list({ limit: 200 })
      return ok({ employees: await Promise.all(page.items.map((e) => employeeView(e as Employee, false))) })
    },
  )

  kit.tool(
    {
      name: 'employees.get',
      description:
        "One employee's setup as it is now: role, description, personality, standing instructions, model, tool lists, projects, channels, watched channels and scheduled tasks. Never secrets or keys. By id or @handle.",
      effect: 'read',
      optIn: true,
      params: { properties: { employee: { type: 'string', description: 'Its id (emp_…) or @handle.' } }, required: ['employee'] },
    },
    async (a) => ok(await employeeView(await findEmployee(a.employee), true)),
  )

  kit.tool(
    {
      name: 'employees.propose',
      description:
        'Propose a new AI employee for an admin to approve, after you interviewed the person who asked and they confirmed the setup you showed them. Nothing is created until an admin approves; what the person may not grant themselves is held for the admin. Never include secrets or tokens: name integrations instead. Returns the proposal; its decision comes back to this session.',
      effect: 'idempotent',
      optIn: true,
      params: {
        properties: {
          name: { type: 'string', description: 'Its name; say it is an AI if the name does not, e.g. "Goal Coach".' },
          handle: { type: 'string', description: 'Its @handle: lowercase letters, digits and dashes. Default: from the name.' },
          ...setupProps,
        },
        required: ['name', 'role', 'description', 'instructions', 'summary'],
      },
    },
    async (a, ctx) => ok(await propose(ctx, 'new', a)),
  )

  kit.tool(
    {
      name: 'employees.propose_change',
      description:
        'Propose a change to an existing employee (not yourself) for an admin to approve: new standing instructions, personality, role or description, tool lists (the whole new list), projects and channels to add, scheduled tasks to add, a model or limits. Give only what changes. Read it first with employees.get. Its decision comes back to this session.',
      effect: 'idempotent',
      optIn: true,
      params: {
        properties: { employee: { type: 'string', description: 'Its id (emp_…) or @handle.' }, ...setupProps },
        required: ['employee', 'summary'],
      },
    },
    async (a, ctx) => {
      const target = await findEmployee(a.employee)
      if (target.id === ctx.employeeId)
        return fail("you can't propose changes to yourself: an admin changes HR's own setup in Settings → Employees")
      return ok(await propose(ctx, 'change', a, target))
    },
  )

  kit.tool(
    {
      name: 'proposals.status',
      description:
        "Where your proposals are: pending, approved (with the new employee) or rejected (with the admin's note). In a conversation with one person, the ones they asked for (whoever drafted them). Give id for one; default: your latest 20.",
      effect: 'read',
      optIn: true,
      params: { properties: { id: { type: 'string', description: 'A proposal id (epr_…).' } } },
    },
    async (a, ctx) => {
      // An employee sees the proposals it drafted; a shared session (an assistant conversation) the ones the
      // person it works for asked for, whoever drafted them (HR does, for the assistant), never another person's.
      const person = deps.sessionPersonFor
        ? await deps.sessionPersonFor({ employeeId: ctx.employeeId, sessionId: ctx.sessionId })
        : undefined
      if (person === null) return ok({ proposals: [] })
      // Proposals the harness drafted about this employee (dreaming, housekeeping) are not its own.
      const visible = (p: Proposal) =>
        !p.data.proposedBy.system &&
        (person === undefined ? p.data.proposedBy.employeeId === ctx.employeeId : p.data.requesterId === person)
      const id = str(a.id)?.trim()
      if (id) {
        const p = await records.get<ProposalData>(PROPOSAL_KIND, id)
        if (!p || !visible(p)) return fail(`proposal ${id} not found`)
        return ok(proposalView(p))
      }
      const page = await records.query<ProposalData>(PROPOSAL_KIND, {
        where: person ? { requesterId: person } : { 'proposedBy.employeeId': ctx.employeeId },
        orderBy: { field: 'createdAt', dir: 'desc' },
        limit: 200,
      })
      return ok({ proposals: page.items.filter(visible).slice(0, 20).map(proposalView) })
    },
  )
}
