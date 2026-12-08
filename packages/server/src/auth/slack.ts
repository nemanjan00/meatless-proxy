import type { ContactData } from '@mp/directory'
import type { StoredRecord } from '@mp/store'
import type { Services } from '../services.ts'
import { accessOf, guestable } from './access.ts'
import { OidcClient, OidcError, type OidcDeps, type OidcPending } from './oidc.ts'
import { contactByEmail } from './sessions.ts'

/**
 * "Sign in with Slack": Slack's OpenID Connect provider (https://slack.com), through the same small client as
 * any OIDC provider (code flow, PKCE, nonce, signed id_token). Slack adds the workspace and the user to the
 * id_token as `https://slack.com/team_id` and `https://slack.com/user_id`.
 */

/** The handle system Slack users are recorded under on contacts (`@mp/integration-slack`'s SLACK_SYSTEM). */
export const SLACK_HANDLE_SYSTEM = 'slack'
const TEAM_CLAIM = 'https://slack.com/team_id'
const USER_CLAIM = 'https://slack.com/user_id'
export const SLACK_ISSUER = 'https://slack.com'

/** The callback path: the redirect URL to register on the Slack app is `<PUBLIC_URL>` plus this. */
export const SLACK_CALLBACK_PATH = '/auth/slack/callback'

/** The account is from another Slack workspace than the deployment's (`SLACK_SIGNIN_TEAM_ID`). */
export class SlackWorkspaceError extends OidcError {
  constructor(readonly got: string | undefined) {
    super(`the account is from another Slack workspace (${got ?? 'none'})`)
  }
}

export interface SlackSignInSettings {
  clientId: string
  clientSecret: string
  teamId: string
  /** `PUBLIC_URL`: the redirect URL is `<origin>/auth/slack/callback`. */
  publicUrl: string
  /** Default https://slack.com; tests point it at a stand-in. */
  issuer?: string
}

/** Who signed in with Slack: their Slack user id and, when Slack vouches for it, their email. */
export interface SlackIdentity {
  userId: string
  teamId: string
  email?: string
}

export class SlackSignIn {
  readonly client: OidcClient

  constructor(
    readonly settings: SlackSignInSettings,
    deps: OidcDeps = {},
  ) {
    this.client = new OidcClient(
      {
        issuer: settings.issuer ?? SLACK_ISSUER,
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        redirectUrl: `${new URL(settings.publicUrl).origin}${SLACK_CALLBACK_PATH}`,
        // Slack's account chooser opens on this workspace; a hint only: `finish()` checks the signed claim.
        authParams: { team: settings.teamId },
      },
      deps,
    )
  }

  /** From the config, or null when Sign in with Slack isn't set up. */
  static fromConfig(cfg: Services['config'], deps: OidcDeps = {}): SlackSignIn | null {
    const { SLACK_SIGNIN_CLIENT_ID: clientId, SLACK_SIGNIN_CLIENT_SECRET: clientSecret, SLACK_SIGNIN_TEAM_ID: teamId } = cfg
    if (!clientId || !clientSecret || !teamId || !cfg.PUBLIC_URL) return null
    return new SlackSignIn(
      {
        clientId,
        clientSecret,
        teamId,
        publicUrl: cfg.PUBLIC_URL,
        ...(cfg.SLACK_SIGNIN_ISSUER ? { issuer: cfg.SLACK_SIGNIN_ISSUER } : {}),
      },
      deps,
    )
  }

  start(next: string): Promise<{ url: string; pending: OidcPending }> {
    return this.client.start(next)
  }

  /** Checks the callback (state, PKCE, nonce, signature) and that the account is in the deployment's workspace. */
  async finish(query: { code?: string; state?: string; error?: string }, pending: OidcPending | null): Promise<SlackIdentity> {
    const { claims, email, emailVerified } = await this.client.verify(query, pending)
    const team = typeof claims[TEAM_CLAIM] === 'string' ? (claims[TEAM_CLAIM] as string) : undefined
    if (team !== this.settings.teamId) throw new SlackWorkspaceError(team)
    const user = typeof claims[USER_CLAIM] === 'string' ? (claims[USER_CLAIM] as string) : String(claims.sub)
    if (!/^[UW][A-Z0-9]+$/.test(user)) throw new OidcError('the id_token has no Slack user id')
    return { userId: user, teamId: team, ...(email && emailVerified ? { email } : {}) }
  }
}

/** Who a Slack sign-in is: a person with an access, a guest (access `none`), or nobody the harness lets in. */
export type SlackMatch =
  | { kind: 'member'; contact: StoredRecord<ContactData> }
  | { kind: 'guest'; contact: StoredRecord<ContactData> }
  | { kind: 'refused'; reason: 'unknown_user' | 'no_access'; contactId?: string }

/**
 * The contact a Slack identity signs in as. By the Slack user id handle first (the Slack integration records
 * it on everyone it sees), else by the verified email, but never a contact that already has another Slack
 * user id (a second account is not the same person). Nobody is created: someone unknown is refused.
 */
export async function matchSlackContact(s: Pick<Services, 'directory' | 'records'>, id: SlackIdentity): Promise<SlackMatch> {
  let contact = (await s.directory.contacts.byHandle(SLACK_HANDLE_SYSTEM, id.userId)) as StoredRecord<ContactData> | null
  if (contact && contact.data.kind !== 'person') contact = null
  if (!contact && id.email) {
    const byEmail = await contactByEmail(s, id.email)
    const other = (byEmail?.data.handles ?? []).some((h) => h.system === SLACK_HANDLE_SYSTEM && h.id !== id.userId)
    if (byEmail && !other) contact = byEmail
  }
  if (!contact) return { kind: 'refused', reason: 'unknown_user' }
  if (accessOf(contact)) return { kind: 'member', contact }
  if (guestable(contact)) return { kind: 'guest', contact }
  return { kind: 'refused', reason: 'no_access', contactId: contact.id }
}
