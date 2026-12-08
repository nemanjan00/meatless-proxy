import { APP_CONFIG_PENDING, type ConfigSecretStore } from '@mp/apps'
import { errorMessage } from '@mp/core'
import type { SecretScope, SecretStore } from '@mp/secrets'
import type { Ref } from '@mp/store'
import { type Alerts, contactTag } from '../alerts.ts'
import { type CapturedSecrets, ANY_EMPLOYEE, CAPTURED_SECRET_KIND, type CapturedSecretData } from '../captured-secrets.ts'
import type { Services } from '../services.ts'

/**
 * The values of apps' secret config vars (docs/spec.md "Apps", config vars): the secret store, scope `app` (the app's
 * id; a pending one under `<app id>.pending`, never injected), resolved only with that exact scope, so an app's names
 * never reach a global, project or employee secret.
 */
export function appConfigSecrets(secrets: SecretStore): ConfigSecretStore {
  const scope = (appId: string, pending: boolean): SecretScope => ({ type: 'app', id: pending ? `${appId}.pending` : appId })
  return {
    set: (appId, name, value, o) => secrets.set(name, value, scope(appId, o.pending), o.by),
    delete: (appId, name, o) => secrets.delete(name, scope(appId, o.pending)),
    values: (appId, names, o) => secrets.resolve(names, { only: scope(appId, !!o?.pending) }),
  }
}

/**
 * A key a person pasted into a message (src/captured-secrets.ts), by its name, for `apps.config { secretFrom }`: only
 * one the employee may use on this person's behalf (pending, sent by the person the work is for, to this employee or
 * to any). Its value is read from exactly its own scope. Null when there is none by that name.
 */
export async function capturedForApp(
  s: Pick<Services, 'capturedSecrets' | 'secrets' | 'records'>,
  ctx: { employeeId: string; requesterId?: string },
  name: string,
): Promise<{ value: string; senderContactId: string } | null> {
  if (!ctx.requesterId) return null
  const page = await s.records.query<CapturedSecretData>(CAPTURED_SECRET_KIND, {
    where: [
      { field: 'name', op: 'eq', value: name },
      { field: 'contactId', op: 'eq', value: ctx.requesterId },
      { field: 'employeeId', op: 'in', value: [ctx.employeeId, ANY_EMPLOYEE] },
      { field: 'status', op: 'eq', value: 'pending' },
    ],
    limit: 10,
  })
  // This employee's own first, then one given to any employee.
  const rec = page.items.find((r) => r.data.employeeId === ctx.employeeId) ?? page.items[0]
  if (!rec) return null
  const only: SecretScope = { type: 'requester', employeeId: rec.data.employeeId, contactId: rec.data.contactId }
  const value = (await s.secrets.resolve([name], { only }))[name]
  return value === undefined ? null : { value, senderContactId: rec.data.contactId }
}

/** Whether a value is a key someone pasted into a message (it is masked as one): it is used by name, never as a value. */
export const isCapturedValue = (captured: Pick<CapturedSecrets, 'redactNow'>, value: string) =>
  captured.redactNow(value) !== value

/**
 * Where the workers run: an employee set secret config vars that wait for the app's owner, so the owner is tagged in
 * #alerts (their inbox) with where to allow them. Returns the unsubscribe.
 */
export function wireAppConfig(s: Services, alerts: Pick<Alerts, 'post'> | null): () => void {
  return s.bus.subscribe<{ appId: string; name: string; names: string[]; by: Ref }>(APP_CONFIG_PENDING, (m) => {
    void (async () => {
      const app = await s.apps.get(m.payload.appId)
      if (!app) return
      const who =
        m.payload.by.kind === 'employee'
          ? ((await s.directory.employees.get(m.payload.by.id))?.data.name ?? 'An employee')
          : 'Someone'
      const tag = await contactTag(s, app.data.ownerContactId)
      const link = s.config.PUBLIC_URL ? ` ${s.config.PUBLIC_URL.replace(/\/+$/, '')}/apps/${app.data.name}` : ''
      const names = m.payload.names.join(', ')
      await alerts?.post(
        `app.config-pending:${app.id}:${names}:${m.at}`,
        {
          condition: 'app.config',
          text: `${who} set the secret config ${m.payload.names.length === 1 ? 'var' : 'vars'} ${names} of the app ${app.data.name}. It isn't used until its owner or an admin allows it: Settings → Config vars on the app's page.${link}`,
          ...(tag ? { tags: [tag] } : {}),
        },
        null,
      )
    })().catch((e) => s.logger.warn('could not tell about a pending config var', { err: errorMessage(e) }))
  })
}
