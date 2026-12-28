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
