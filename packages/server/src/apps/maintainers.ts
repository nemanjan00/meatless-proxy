import { errorMessage } from '@mp/core'
import type { ContactData } from '@mp/directory'
import type { RecordChanged, StoredRecord } from '@mp/store'
import { type Alerts, contactTag } from '../alerts.ts'
import type { Services } from '../services.ts'

/**
 * Employees that leave (their record deleted, or their contact marked as left or deactivated) are taken off every app
 * they maintained (docs/spec.md "Apps"). The apps stay and keep running; each owner hears of it in #alerts, tagged, so
 * it is in their inbox, and an app with no maintainers left says nobody can deploy it until one is added.
 */
export async function dropLeavingMaintainer(s: Services, alerts: Pick<Alerts, 'post'> | null, employeeId: string) {
  const changed = await s.apps.dropMaintainer(employeeId)
  if (!changed.length) return changed
  const emp = await s.directory.employees.get(employeeId).catch(() => null)
  const who = emp?.data.name ?? 'An employee'
  for (const a of changed) {
    const tag = await contactTag(s, a.data.ownerContactId)
    const text = `${who} left and no longer maintains the app ${a.data.name}.${
      a.data.maintainers.length
        ? ''
        : ' It has no maintainers now: it keeps running, but nobody can deploy it until its owner adds one on its page.'
    }`
    await alerts
      ?.post(
        `app.maintainer-left:${a.id}:${employeeId}`,
        { condition: 'app.maintainers', text, ...(tag ? { tags: [tag] } : {}) },
        null,
      )
      .catch((e) => s.logger.warn('could not post an app alert', { appId: a.id, err: errorMessage(e) }))
  }
  return changed
}

/** Watches for employees leaving, where the workers run. Returns the unsubscribe. */
export function wireAppMaintainers(s: Services, alerts: Pick<Alerts, 'post'> | null): () => void {
  const handle = (employeeId: string) =>
    void dropLeavingMaintainer(s, alerts, employeeId).catch((e) =>
      s.logger.warn('could not update app maintainers', { employeeId, err: errorMessage(e) }),
    )
  return s.bus.subscribe<RecordChanged>('record.changed', (m) => {
    const p = m.payload
    if (p.kind === 'employee' && p.op === 'delete') return handle(p.id)
    if (p.kind !== 'contact' || p.op !== 'update') return
    void (async () => {
      const c = (await s.directory.contacts.get(p.id)) as StoredRecord<ContactData> | null
      if (c?.data.kind !== 'ai' || (c.data.status !== 'left' && !c.data.deactivatedAt)) return
      const emp = await s.directory.employees.byContact(c.id)
      if (emp) handle(emp.id)
    })().catch((e) => s.logger.debug('app maintainer check failed', { err: errorMessage(e) }))
  })
}
