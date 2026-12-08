/**
 * App names are DNS labels: the app's address is `<name>.<APPS_DOMAIN>`. 3 to 32 characters, lowercase letters,
 * digits and single hyphens, starting with a letter and not ending with a hyphen.
 */
export const APP_NAME_RE = /^[a-z](?:[a-z0-9]|-(?!-)){1,30}[a-z0-9]$/

/** Names that would read as the harness's own (or a mail or web host) on the apps domain. */
export const RESERVED_APP_NAMES: ReadonlySet<string> = new Set([
  'www',
  'api',
  'app',
  'apps',
  'admin',
  'auth',
  'login',
  'mail',
  'smtp',
  'static',
  'assets',
  'cdn',
  'preview',
  'previews',
  'artifacts',
  'vegan',
  'harness',
  'status',
  'localhost',
])

/** Why a name can't be an app's (null: it can). */
export function invalidAppName(name: unknown): string | null {
  if (typeof name !== 'string' || !APP_NAME_RE.test(name))
    return 'an app name is 3-32 lowercase letters, digits and single hyphens, starting with a letter (e.g. lunch-poll)'
  if (RESERVED_APP_NAMES.has(name)) return `${name} is reserved: pick another name`
  return null
}

/** The app name in a host on the apps domain (`lunch-poll.apps.example.com` → `lunch-poll`), or null. */
export function appNameOfHost(host: string, domain: string): string | null {
  const h = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
  const suffix = `.${domain.toLowerCase()}`
  if (!h.endsWith(suffix)) return null
  const label = h.slice(0, -suffix.length)
  return APP_NAME_RE.test(label) ? label : null
}
