export { CONSENT_PATH, oauthRoutes, type OAuthRoutesOptions } from './routes.ts'
export { OAUTH_KINDS, type OAuthResource } from './schema.ts'
export {
  ACCESS_PREFIX,
  ACCESS_TOKEN_TTL_MS,
  contactForBearer,
  signInForBearer,
  CODE_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  revokeGrantsOf,
  verifyAccessToken,
  wwwAuthenticate,
} from './service.ts'
