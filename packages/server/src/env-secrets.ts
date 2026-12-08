import type { SecretStore } from '@mp/secrets'
import { GITHUB_HOOKS_TOKEN_SECRET, HOOKS_TOKEN_SECRET } from './integrations/provisioning.ts'
import { INTEGRATION_SPECS, secretNamesOf } from './integrations/specs.ts'
import { SSH_KEY_SECRET } from './ssh.ts'

/**
 * Secrets the harness keeps for itself: never put into an environment, even when an admin allows the
 * name for an employee. With an integration's token in a container the model could do what its tools
 * refuse (e.g. merge with the GitLab or GitHub token); with the SSH key, push past the git tools' rules.
 */
export function reservedSecret(name: string): boolean {
  const own = new Set([
    SSH_KEY_SECRET,
    HOOKS_TOKEN_SECRET,
    GITHUB_HOOKS_TOKEN_SECRET,
    ...Object.values(INTEGRATION_SPECS).flatMap(secretNamesOf),
  ])
  return own.has(name) || name.startsWith('MCP_')
}

/**
 * The values of the secrets an environment asks for, in the employee's and project's scope (and the requester's
 * own, keys they pasted into a message), without the reserved ones.
 */
export function envSecretValues(
  secrets: Pick<SecretStore, 'resolve'>,
  names: string[],
  ctx: { employeeId: string; projectId?: string; requesterId?: string },
): Promise<Record<string, string>> {
  const wanted = names.filter((n) => !reservedSecret(n))
  return wanted.length ? secrets.resolve(wanted, { ...ctx, tool: 'env.up' }) : Promise.resolve({})
}
