import type * as Api from '@mp/api'
import type { KindSchema } from '@mp/core'
import { Hono } from 'hono'
import { principalOf } from './auth/guard.ts'
import { BadRequestError, jsonBody } from './http/util.ts'
import { integrationsStatus } from './integrations/status.ts'
import type { Services } from './services.ts'

/** Whether an admin dismissed the first-run checklist. The record key is the contact id. */
export const setupChecklistStateSchema: KindSchema = {
  kind: 'setup_checklist_state',
  prefix: 'scl',
  description: "An admin's first-run checklist state: whether they dismissed it.",
  core: [
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'dismissedAt', type: 'timestamp', description: 'When they dismissed it; unset: it shows.' },
  ],
}

interface StateData extends Record<string, unknown> {
  contactId: string
  dismissedAt?: string
}

const LABELS: Record<string, string> = {
  slack: 'Slack',
  gitlab: 'GitLab',
  github: 'GitHub',
  linear: 'Linear',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
}
const integrationLabel = (name: string) => LABELS[name] ?? name

/** The inbox item's id: one per admin, so read and cleared state apply as for any other item. */
export const SETUP_ITEM_ID = 'setup:checklist'

/**
 * The first-run checklist (docs/spec.md#first-run-checklist): create an employee, connect a system, add people, set
 * limits and pricing, send a first message. Every step is checked from real state each time (records, secret
 * metadata, prices), never ticked by hand; each links to the guided setup for it. Admins see it on Now and as one
 * inbox item until it is complete or they dismiss it.
 */
export class SetupChecklist {
  constructor(private s: Services) {
    if (!s.records.kinds.has(setupChecklistStateSchema.kind)) s.records.kinds.define(setupChecklistStateSchema)
  }

  private state(contactId: string) {
    return this.s.records.getByKey<StateData>(setupChecklistStateSchema.kind, contactId)
  }

  async status(contactId: string): Promise<Api.SetupChecklist> {
    const s = this.s
    const employees = (await s.directory.employees.list()).items
    const first = employees[0]
    const integrations = await integrationsStatus(s, null)
    const connected = integrations.employees.flatMap((e) =>
      Object.entries(e.integrations)
        .filter(([, v]) => v.token)
        .map(([name]) => name),
    )
    const people = (
      await s.records.query('contact', { where: [{ field: 'kind', op: 'eq', value: 'person' }], limit: 2 })
    ).items.filter((c) => c.id !== contactId)
    const overrides = await s.usage.limits.list()
    const defaults = await s.usage.limits.defaults()
    const limited =
      overrides.length > 0 ||
      (defaults.budgets ?? []).length > 0 ||
      Object.entries(defaults).some(([k, v]) => k !== 'budgets' && k !== 'warnAt' && typeof v === 'number')
    const model = s.config.MODEL ?? s.model.defaultModel
    const priced = !model || !!s.usage.priceOf(model)
    const fromPeople = (
      await s.records.query('message', { where: [{ field: 'author.kind', op: 'eq', value: 'contact' }], limit: 1 })
    ).items.length
    const fromIntegrations = (
      await s.records.query('event', {
        where: [{ field: 'type', op: 'in', value: ['message.posted', 'message.direct', 'message.mentioned'] }],
        limit: 1,
      })
    ).items.length

    const steps: Api.SetupChecklistStep[] = [
      {
        id: 'employee',
        title: 'Create an employee',
        detail: employees.length
          ? `${employees.length === 1 ? first!.data.name : `${employees.length} employees`} ready.`
          : 'An AI employee with its own name, handle and accounts.',
        done: employees.length > 0,
        href: '/settings/employees',
      },
      {
        id: 'integrations',
        title: 'Connect Slack, GitLab, Linear or GitHub',
        detail: connected.length
          ? `Connected: ${[...new Set(connected)].map(integrationLabel).join(', ')}.`
          : 'The guided setup on the employee’s page checks every step.',
        done: connected.length > 0,
        href: first ? `/employees/${first.id}?setup=slack` : '/settings/integrations',
      },
      {
        id: 'people',
        title: 'Add people',
        detail: people.length ? 'Others can sign in and talk to the employees.' : 'Add the people who work with the employees.',
        done: people.length > 0,
        href: '/contacts',
      },
      {
        id: 'limits',
        title: 'Set limits and pricing',
        detail: !limited
          ? 'No daily budget or cap yet: one keeps a runaway run cheap.'
          : !priced
            ? `${model} has no price, so its cost counts as $0.`
            : 'Budgets are set and the model has a price.',
        done: limited && priced,
        href: limited ? '/settings/pricing' : '/settings/limits',
      },
      {
        id: 'message',
        title: 'Send a first message',
        detail:
          fromPeople || fromIntegrations
            ? 'The employees have heard from people.'
            : 'Say hello in chat, or tag the employee in Slack.',
        done: fromPeople + fromIntegrations > 0,
        href: '/chat',
      },
    ]
    const done = steps.filter((x) => x.done).length
    const st = await this.state(contactId)
    return { steps, done, total: steps.length, complete: done === steps.length, dismissed: !!st?.data.dismissedAt }
  }

  async setDismissed(contactId: string, dismissed: boolean): Promise<void> {
    const kind = setupChecklistStateSchema.kind
    const st = await this.state(contactId)
    const data: StateData = { contactId, ...(dismissed ? { dismissedAt: this.s.clock.iso() } : {}) }
    if (st) await this.s.records.update<StateData>(kind, st.id, data, { replace: true, expectedVersion: st.version })
    else await this.s.records.create<StateData>(kind, data, { key: contactId })
  }

  /** The inbox item for an admin while the checklist is neither complete nor dismissed. */
  async inboxItem(contactId: string): Promise<Omit<Api.InboxItem, 'read'> | null> {
    const c = await this.status(contactId)
    if (c.complete || c.dismissed) return null
    const next = c.steps.find((x) => !x.done)!
    const first = (await this.s.directory.employees.list()).items[0]
    return {
      id: SETUP_ITEM_ID,
      type: 'setup',
      title: 'Finish setting up',
      detail: `${c.done} of ${c.total} done. Next: ${next.title.toLowerCase()}.`,
      // Stable, so reading it sticks: when the deployment got its first employee (or a fixed start).
      at: first?.createdAt ?? new Date(0).toISOString(),
    }
  }
}

/** `GET /api/setup/checklist` and `PUT /api/setup/checklist` body `{ dismissed }`: admins (see `GUARD_RULES`). */
export function setupChecklistRoutes(s: Services): Hono {
  const app = new Hono()
  const checklist = new SetupChecklist(s)
  app.get('/api/setup/checklist', async (c) => c.json(await checklist.status(principalOf(c).contactId)))
  app.put('/api/setup/checklist', async (c) => {
    const body = await jsonBody<{ dismissed?: unknown }>(c)
    if (typeof body.dismissed !== 'boolean') throw new BadRequestError('dismissed must be true or false')
    const me = principalOf(c).contactId
    await checklist.setDismissed(me, body.dismissed)
    return c.json(await checklist.status(me))
  })
  return app
}
