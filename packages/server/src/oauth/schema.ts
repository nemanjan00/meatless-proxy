import type { KindSchema } from '@mp/core'
import type { Records } from '@mp/records'

/**
 * The records of vegan's own OAuth authorization server (docs/spec.md "Signing in apps with OAuth"). Every secret
 * (request id, code, access and refresh token) is stored only as its sha256, as the record key.
 */

/** Which MCP server a token is for: `/mcp` or `/mcp/admin`. */
export type OAuthResource = 'mcp' | 'admin'

export const RESOURCE_PATHS: Record<OAuthResource, string> = { mcp: '/mcp', admin: '/mcp/admin' }
/** The scope each resource is granted with (informational: the resource is the audience). */
export const RESOURCE_SCOPES: Record<OAuthResource, string> = { mcp: 'mcp', admin: 'mcp:admin' }

export const oauthClientSchema: KindSchema = {
  kind: 'oauth_client',
  prefix: 'ocl',
  description: 'An app registered with dynamic client registration (RFC 7591): a public client, PKCE only.',
  titleField: 'name',
  core: [
    { name: 'name', type: 'string', required: true },
    { name: 'redirectUris', type: 'list', of: { type: 'string' }, required: true },
    { name: 'clientUri', type: 'string' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'grantedAt', type: 'timestamp', description: 'When someone first approved it: clients nobody approved are pruned.' },
  ],
}

export const oauthRequestSchema: KindSchema = {
  kind: 'oauth_request',
  prefix: 'oaq',
  description: 'A pending authorization request, waiting for the person to sign in and approve or deny it.',
  core: [
    { name: 'clientId', type: 'ref', ref: 'oauth_client', required: true },
    { name: 'redirectUri', type: 'string', required: true },
    { name: 'codeChallenge', type: 'string', required: true },
    { name: 'resource', type: 'enum', values: ['mcp', 'admin'], required: true },
    { name: 'state', type: 'string' },
    { name: 'csrf', type: 'string', required: true },
    { name: 'contactId', type: 'ref', ref: 'contact', description: 'The person who opened it first: only they decide.' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'expiresAt', type: 'timestamp', required: true },
    { name: 'decidedAt', type: 'timestamp' },
  ],
}

export const oauthCodeSchema: KindSchema = {
  kind: 'oauth_code',
  prefix: 'oac',
  description: 'A one-time authorization code (60 seconds). The record key is its sha256.',
  core: [
    { name: 'clientId', type: 'ref', ref: 'oauth_client', required: true },
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'redirectUri', type: 'string', required: true },
    { name: 'codeChallenge', type: 'string', required: true },
    { name: 'resource', type: 'enum', values: ['mcp', 'admin'], required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'expiresAt', type: 'timestamp', required: true },
    { name: 'usedAt', type: 'timestamp' },
    {
      name: 'grantId',
      type: 'ref',
      ref: 'oauth_grant',
      description: 'The grant the code became: revoked if the code is replayed.',
    },
  ],
}

export const oauthGrantSchema: KindSchema = {
  kind: 'oauth_grant',
  prefix: 'oag',
  description: 'An app a person signed in with OAuth: one token family (its access and rotating refresh tokens).',
  core: [
    { name: 'clientId', type: 'ref', ref: 'oauth_client', required: true },
    { name: 'contactId', type: 'ref', ref: 'contact', required: true },
    { name: 'resource', type: 'enum', values: ['mcp', 'admin'], required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'expiresAt', type: 'timestamp', required: true, description: 'When its newest refresh token expires.' },
    { name: 'lastUsedAt', type: 'timestamp' },
    { name: 'revokedAt', type: 'timestamp' },
    { name: 'revokedBy', type: 'string', description: 'A contact id, `client` (the app) or `reuse` (a replayed token).' },
  ],
}

export const oauthTokenSchema: KindSchema = {
  kind: 'oauth_token',
  prefix: 'oat',
  description: 'An access or refresh token of a grant. The record key is its sha256.',
  core: [
    { name: 'grantId', type: 'ref', ref: 'oauth_grant', required: true },
    { name: 'type', type: 'enum', values: ['access', 'refresh'], required: true },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'expiresAt', type: 'timestamp', required: true },
    { name: 'usedAt', type: 'timestamp', description: 'A refresh token that was exchanged: using it again revokes the grant.' },
    { name: 'revokedAt', type: 'timestamp' },
  ],
}

export const oauthAuditSchema: KindSchema = {
  kind: 'oauth_audit',
  prefix: 'oau',
  description: 'What happened with OAuth apps: registrations, approvals, denials, token reuse, revocations.',
  core: [
    {
      name: 'event',
      type: 'enum',
      values: ['registered', 'approved', 'denied', 'code_reuse', 'refresh_reuse', 'revoked'],
      required: true,
    },
    { name: 'at', type: 'timestamp', required: true },
    { name: 'clientId', type: 'string' },
    { name: 'contactId', type: 'string' },
    { name: 'grantId', type: 'string' },
    { name: 'by', type: 'string' },
    { name: 'address', type: 'string' },
  ],
}

/** The OAuth record kinds: credentials, never exposed by the generic records API. */
export const OAUTH_KINDS = ['oauth_client', 'oauth_request', 'oauth_code', 'oauth_grant', 'oauth_token', 'oauth_audit'] as const

export interface OAuthClientData extends Record<string, unknown> {
  name: string
  redirectUris: string[]
  clientUri?: string
  createdAt: string
  grantedAt?: string
}

export interface OAuthRequestData extends Record<string, unknown> {
  clientId: string
  redirectUri: string
  codeChallenge: string
  resource: OAuthResource
  state?: string
  csrf: string
  contactId?: string
  createdAt: string
  expiresAt: string
  decidedAt?: string
}

export interface OAuthCodeData extends Record<string, unknown> {
  clientId: string
  contactId: string
  redirectUri: string
  codeChallenge: string
  resource: OAuthResource
  createdAt: string
  expiresAt: string
  usedAt?: string
  grantId?: string
}

export interface OAuthGrantData extends Record<string, unknown> {
  clientId: string
  contactId: string
  resource: OAuthResource
  createdAt: string
  expiresAt: string
  lastUsedAt?: string
  revokedAt?: string
  revokedBy?: string
}

export interface OAuthTokenData extends Record<string, unknown> {
  grantId: string
  type: 'access' | 'refresh'
  createdAt: string
  expiresAt: string
  usedAt?: string
  revokedAt?: string
}

export interface OAuthAuditData extends Record<string, unknown> {
  event: 'registered' | 'approved' | 'denied' | 'code_reuse' | 'refresh_reuse' | 'revoked'
  at: string
  clientId?: string
  contactId?: string
  grantId?: string
  by?: string
  address?: string
}

/** Defines the OAuth record kinds (idempotent). */
export function defineOAuthKinds(records: Records) {
  for (const k of [oauthClientSchema, oauthRequestSchema, oauthCodeSchema, oauthGrantSchema, oauthTokenSchema, oauthAuditSchema])
    if (!records.kinds.has(k.kind)) records.kinds.define(k)
}
