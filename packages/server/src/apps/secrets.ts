import type { App } from '@mp/apps'
import { DeniedError, type Logger, ValidationError } from '@mp/core'
import type { Directory } from '@mp/directory'
import type { SecretStore } from '@mp/secrets'
import { envSecretValues, reservedSecret } from '../env-secrets.ts'

/**
 * An app's secrets, resolved each time one of its containers starts (docs/spec.md "Apps"): only names an admin allowed
 * for the employee it runs as (the maintainer that deployed it last) (Settings → Employees → Secrets in environments, the same list as environments), never the
 * harness's own credentials, in the employee's scope. A name that isn't allowed or has no value is refused.
 * Every use is logged with the names, never the values.
 */
export function appSecretResolver(deps: {
  directory: Pick<Directory, 'employees'>
  secrets: Pick<SecretStore, 'resolve'>
  logger: Logger
}) {
  return async (names: string[], app: App): Promise<Record<string, string>> => {
    if (!names.length) return {}
    const emp = await deps.directory.employees.get(app.data.runAs)
    const allowed = emp?.data.envSecrets ?? []
    const refused = names.filter((n) => reservedSecret(n) || !allowed.includes(n))
    if (refused.length)
      throw new DeniedError(
        `secrets not allowed for this employee's apps: ${refused.join(', ')}. An admin allows them on the employee's page (Secrets in environments)`,
      )
    const values = await envSecretValues(deps.secrets, names, { employeeId: app.data.runAs })
    const unset = names.filter((n) => values[n] === undefined)
    if (unset.length)
      throw new ValidationError(`secrets with no value: ${unset.join(', ')}. An admin sets them in Settings → Secrets`)
    deps.logger.info('secret.used', { names, appId: app.id, app: app.data.name, employeeId: app.data.runAs })
    return values
  }
}
