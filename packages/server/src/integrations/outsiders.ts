import { beforeDeliver } from '@mp/router'
import type { Services } from '../services.ts'
import { isIntegrationDm } from '../auth/visibility.ts'

/**
 * Employees don't take DMs from outsiders unless they're set to (`outsiderDms: true`): a direct message (a Slack DM or
 * group DM) from a contact who is a guest or from another organisation (`outside`, src/integrations/identity.ts)
 * isn't delivered to them. Messages in channels still are, like anyone's. Someone not known to be an
 * outsider (not looked up yet) gets through, except where anyone may write (WhatsApp): there, whoever isn't linked to a
 * contact is an outsider, whatever name they use.
 */
const OPEN_TO_ANYONE = new Set(['integration:whatsapp'])
/** Whether nobody known wrote this, in a system where anyone may (`message.failed` is about the employee's own message). */
const isStranger = (d: { source: string; type: string }) => OPEN_TO_ANYONE.has(d.source) && d.type !== 'message.failed'

export function wireOutsiderDms(s: Pick<Services, 'hooks' | 'directory' | 'sessions' | 'logger'>): () => void {
  return s.hooks.on(beforeDeliver, async ({ event, delivery }) => {
    if (!isIntegrationDm(event.data)) return undefined
    const actor = event.data.actorContactId ? await s.directory.contacts.get(event.data.actorContactId) : null
    const outside = actor ? actor.data.outside : isStranger(event.data) ? 'external' : undefined
    if (outside !== 'guest' && outside !== 'external') return undefined
    const session = await s.sessions.get(delivery.sessionId)
    const employee = session ? await s.directory.employees.get(session.data.employeeId) : null
    if (!employee || employee.data.outsiderDms === true) return undefined
    s.logger.info('direct message from an outsider not delivered', { employeeId: employee.id, eventId: event.id, outside })
    return { skip: `${employee.data.name} doesn't take direct messages from people outside the company (${outside})` }
  })
}
