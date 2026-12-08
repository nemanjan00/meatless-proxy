import { ApiRequestError, type ConnectedApp, type OAuthApi, type OAuthConsentRequest } from '@mp/api'
import { mockId } from './data.ts'

/** What the OAuth mock borrows from the mock API. */
export interface MockOAuthHelpers {
  delay<T>(v: T): Promise<T>
  iso(): string
  me: { id: string; name: string }
}

/**
 * Apps signed in with OAuth: one connected app, and a consent request `mpq_demo` (Claude.ai, for `/mcp`) to try
 * the consent screen at `/oauth/consent?request=mpq_demo`.
 */
export function createMockOAuthApi(h: MockOAuthHelpers): OAuthApi {
  const apps: ConnectedApp[] = [
    {
      id: mockId('oag', 'A1'),
      clientId: mockId('ocl', 'C1'),
      clientName: 'Claude',
      redirectHost: 'claude.ai',
      resource: 'mcp',
      contactId: h.me.id,
      contactName: h.me.name,
      createdAt: h.iso(),
      lastUsedAt: h.iso(),
    },
  ]
  const requests = new Map<string, OAuthConsentRequest>([
    [
      'mpq_demo',
      {
        id: 'mpq_demo',
        client: { id: mockId('ocl', 'C2'), name: 'Claude' },
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        redirectHost: 'claude.ai',
        resource: 'mcp',
        resourceUrl: `${typeof location === 'undefined' ? 'http://localhost' : location.origin}/mcp`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        csrf: 'csrf-demo',
      },
    ],
  ])
  const pending = (id: string) => {
    const r = requests.get(id)
    if (!r) throw new ApiRequestError(404, 'not_found', 'sign-in request not found')
    return r
  }
  const answer = (id: string, csrf: string, approve: boolean) => {
    const r = pending(id)
    if (csrf !== r.csrf) throw new ApiRequestError(403, 'denied', 'this sign-in request was not opened here')
    requests.delete(id)
    const u = new URL(r.redirectUri)
    if (approve) {
      u.searchParams.set('code', 'mpc_mock')
      apps.unshift({
        id: mockId('oag', `A${apps.length + 1}`),
        clientId: r.client.id,
        clientName: r.client.name,
        redirectHost: r.redirectHost,
        resource: r.resource,
        contactId: h.me.id,
        contactName: h.me.name,
        createdAt: h.iso(),
      })
    } else u.searchParams.set('error', 'access_denied')
    return { redirect: u.toString() }
  }
  return {
    oauthRequest: async (id) => h.delay(pending(id)),
    approveOAuthRequest: async (id, csrf) => h.delay(answer(id, csrf, true)),
    denyOAuthRequest: async (id, csrf) => h.delay(answer(id, csrf, false)),
    connectedApps: (q = {}) => h.delay(apps.filter((a) => q.all || a.contactId === h.me.id)),
    revokeConnectedApp: async (id) => {
      const i = apps.findIndex((a) => a.id === id)
      if (i < 0) throw new ApiRequestError(404, 'not_found', `connected app ${id}`)
      apps.splice(i, 1)
      return h.delay(undefined)
    },
  }
}
