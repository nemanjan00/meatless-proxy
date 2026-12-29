import type { Json, KindSchema } from '@mp/core'
import type { DatabaseEngine, ParamType } from '@mp/database'
import { DATABASE_ENGINES } from '@mp/database'

export const DATABASE_KIND = 'employee_database'
export const SAVED_QUERY_KIND = 'saved_query'
/** Kinds with their own API: the generic records API doesn't show them. */
export const DATABASE_RECORD_KINDS = [DATABASE_KIND, SAVED_QUERY_KIND] as const

/** A database one employee may read. The connection URL is in the secret store, never here. Key: `<employee>:<name>`. */
export interface DatabaseData extends Record<string, unknown> {
  employeeId: string
  /** A slug, unique for the employee: what its tools and saved queries call it. */
  name: string
  engine: DatabaseEngine
  /** What is in it: the employee chooses a database by this. */
  description?: string
  /** Where it is, without the login. */
  target: string
  /** Changes with the URL, so open connections to the old one are dropped. */
  urlRef: string
  version: string
  /** Whether the login was seen to only read; false: the engine doesn't say. A login that may write isn't accepted. */
  readOnlyLogin: boolean
}

/** A parameter of a saved query, filled into `{{name}}`. */
export interface QueryParam {
  name: string
  type: ParamType
  description?: string
  /** Used when no value is given. A date or datetime may be relative to now: `now`, `now-7d`. */
  default?: string | number | boolean | string[] | number[]
  /** The only values it takes. */
  options?: (string | number)[]
  /** May be left out without a default: the query gets null. */
  optional?: boolean
}

/** A query an employee keeps under a name, run again with other arguments. Key: `<employee>:<name>`. */
export interface SavedQueryData extends Record<string, unknown> {
  employeeId: string
  name: string
  description: string
  /** The database's name, not its id: one set up again under the same name keeps its queries. */
  database?: string
  /** Or the MCP server's tool it calls, one that only reads: then `query` is the tool's arguments. */
  tool?: string
  /** For a tool: where the rows are in its answer (`data.items`). Default: the only list in it. */
  rows?: string
  query: Json
  params: QueryParam[]
}

export const databaseKind: KindSchema = {
  kind: DATABASE_KIND,
  prefix: 'edb',
  description: 'A database an employee may read, set up by an admin. Its connection URL is in the secret store.',
  titleField: 'name',
  core: [
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'name', type: 'string', required: true },
    { name: 'engine', type: 'enum', values: [...DATABASE_ENGINES], required: true },
    { name: 'description', type: 'string' },
    { name: 'target', type: 'string', required: true, description: 'Host and database, without the login.' },
    { name: 'urlRef', type: 'string', required: true },
    { name: 'version', type: 'string', required: true },
    { name: 'readOnlyLogin', type: 'boolean', required: true },
  ],
}

export const savedQueryKind: KindSchema = {
  kind: SAVED_QUERY_KIND,
  prefix: 'sqr',
  description: 'A query an employee saved, of a database or through a tool that only reads, with typed parameters.',
  titleField: 'name',
  core: [
    { name: 'employeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'name', type: 'string', required: true },
    { name: 'description', type: 'string', required: true },
    { name: 'database', type: 'string' },
    { name: 'tool', type: 'string' },
    { name: 'rows', type: 'string' },
    { name: 'query', type: 'json', required: true },
    { name: 'params', type: 'json', required: true },
  ],
}
