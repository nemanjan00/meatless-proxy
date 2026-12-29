// ─── Databases ──────────────────────────────────────────────────────────────
//
// Databases an employee reads directly. Admins only. The connection URL is
// write-only: the API never returns it.

export type DatabaseEngineName = 'postgres' | 'redis' | 'mongo' | 'elastic'

export interface DatabaseInfo {
  id: string
  employeeId: string
  /** What the employee calls it; unique for the employee. */
  name: string
  engine: DatabaseEngineName
  description?: string
  /** Host and database, without the login. */
  target: string
  /** Product and version, as seen when its URL was set. */
  version: string
  /** Whether the login was seen to only read; false: the database doesn't say. One that may write isn't accepted. */
  readOnlyLogin: boolean
  /** Queries the employee saved on it. */
  savedQueries: number
  createdAt: string
  updatedAt: string
}

/** `POST /api/databases`. */
export interface DatabaseCreate {
  employeeId: string
  name: string
  /** `postgres://`, `redis://`, `mongodb://` or `https://` (Elasticsearch), with a read-only login. */
  url: string
  /** The kind of database it should be. Default: what the URL's protocol says. */
  engine?: DatabaseEngineName
  description?: string
}

/** `PATCH /api/databases/:id`. The name and the engine stay. */
export interface DatabasePatch {
  /** Leave out to keep the current one. */
  url?: string
  description?: string
}

export interface DatabaseChecked {
  database: DatabaseInfo
  /** What the admin should know about the login. */
  warnings: string[]
}

/** `POST /api/databases/test`: tries a connection and keeps nothing. */
export interface DatabaseTestRequest {
  url: string
  /** The kind of database it should be. Default: what the URL's protocol says. */
  engine?: DatabaseEngineName
}

/** How a test of a connection went: what adding the database would say. */
export interface DatabaseTest {
  ok: boolean
  /** Why not: it can't be reached, the login is refused, or it may write. */
  error?: string
  version?: string
  /** See `DatabaseInfo.readOnlyLogin`. */
  readOnlyLogin?: boolean
  warnings: string[]
}

// ─── Connection forms ───────────────────────────────────────────────────────

/** `verify`: TLS with the certificate checked. `insecure`: TLS with any certificate (a self-signed one). */
export type DatabaseTls = 'off' | 'verify' | 'insecure'

/** One entry of the list of databases a person picks from: products that speak the same protocol share an engine. */
export interface DatabaseType {
  id: string
  label: string
  engine: DatabaseEngineName
  port: number
  /** What a URL of it looks like. */
  example: string
  /** What `database` is, and what it is when left out (without that, it's required). Absent: it has none. */
  database?: { label: string; default?: string }
  /** The choices of TLS the driver has. */
  tls: DatabaseTls[]
  /** Fields only some have. */
  extra?: 'authDatabase' | 'apiKey'
}

const like = (type: DatabaseType, id: string, label: string): DatabaseType => ({ ...type, id, label })

const POSTGRES: DatabaseType = {
  id: 'postgres',
  label: 'PostgreSQL',
  engine: 'postgres',
  port: 5432,
  example: 'postgres://reader:pass@db.example.com:5432/shop',
  database: { label: 'Database' },
  tls: ['off', 'verify', 'insecure'],
}
const REDIS: DatabaseType = {
  id: 'redis',
  label: 'Redis',
  engine: 'redis',
  port: 6379,
  example: 'redis://reader:pass@db.example.com:6379/0',
  database: { label: 'Database number', default: '0' },
  tls: ['off', 'verify'],
}
const ELASTIC: DatabaseType = {
  id: 'elasticsearch',
  label: 'Elasticsearch',
  engine: 'elastic',
  port: 9200,
  example: 'https://reader:pass@db.example.com:9200',
  tls: ['off', 'verify'],
  extra: 'apiKey',
}

/** Every database an employee can read, as people know them. */
export const DATABASE_TYPES: readonly DatabaseType[] = [
  POSTGRES,
  like(POSTGRES, 'timescale', 'TimescaleDB'),
  REDIS,
  like(REDIS, 'valkey', 'Valkey'),
  {
    id: 'mongodb',
    label: 'MongoDB',
    engine: 'mongo',
    port: 27017,
    example: 'mongodb://reader:pass@db.example.com:27017/shop',
    database: { label: 'Database' },
    tls: ['off', 'verify', 'insecure'],
    extra: 'authDatabase',
  },
  ELASTIC,
  like(ELASTIC, 'opensearch', 'OpenSearch'),
]

/** A connection as separate fields, all as typed. */
export interface DatabaseFields {
  host: string
  port: string
  username: string
  password: string
  database: string
  tls: DatabaseTls
  /** MongoDB: the database the user was made in, when it's another one. */
  authDatabase: string
  /** Elasticsearch: instead of a username and password. */
  apiKey: string
}

/** The connection URL of these fields, everything encoded. Throws an `Error` saying what is missing or wrong. */
export function databaseUrl(type: DatabaseType, f: DatabaseFields): string {
  const host = f.host.trim()
  if (!host) throw new Error('Enter the host.')
  if (/[\s/@?#]/.test(host)) throw new Error('The host is a name or an IP address only: to paste a whole URL, switch to URL.')
  const ipv6 = host.replace(/^\[|\]$/g, '')
  const isIpv6 = (ipv6.match(/:/g) ?? []).length > 1
  if (host.includes(':') && !isIpv6) throw new Error('The port goes in its own field.')
  const port = f.port.trim() || String(type.port)
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('The port must be a number from 1 to 65535.')
  const database = f.database.trim() || type.database?.default || ''
  if (type.database && !database) throw new Error(`Enter the ${type.database.label.toLowerCase()}.`)
  if (type.engine === 'redis' && !/^\d+$/.test(database)) throw new Error('A Redis database is a number, usually 0.')

  const on = f.tls !== 'off'
  const protocol = {
    postgres: 'postgres',
    redis: on ? 'rediss' : 'redis',
    mongo: 'mongodb',
    elastic: on ? 'https' : 'http',
  }[type.engine]
  const query = new URLSearchParams()
  if (type.engine === 'postgres' && on) {
    if (f.tls === 'insecure') query.set('uselibpqcompat', 'true')
    query.set('sslmode', f.tls === 'insecure' ? 'require' : 'verify-full')
  }
  if (type.engine === 'mongo') {
    if (on) query.set('tls', 'true')
    if (f.tls === 'insecure') query.set('tlsAllowInvalidCertificates', 'true')
    if (f.authDatabase.trim()) query.set('authSource', f.authDatabase.trim())
  }
  const apiKey = type.extra === 'apiKey' ? f.apiKey.trim() : ''
  if (apiKey) query.set('api_key', apiKey)

  const user = f.username.trim()
  if (f.password && !user && type.engine !== 'redis' && !apiKey) throw new Error('Enter the username.')
  const login = !apiKey && (user || f.password) ? `${encodeURIComponent(user)}:${encodeURIComponent(f.password)}@` : ''
  const path = type.database ? `/${encodeURIComponent(database)}` : ''
  return `${protocol}://${login}${isIpv6 ? `[${ipv6}]` : host}:${port}${path}${query.size ? `?${query}` : ''}`
}
