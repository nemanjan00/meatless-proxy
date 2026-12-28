import type { Json } from '@mp/core'

/** The kinds of database the harness reads. TimescaleDB is Postgres, Valkey is Redis, OpenSearch is Elasticsearch. */
export type DatabaseEngine = 'postgres' | 'redis' | 'mongo' | 'elastic'
export const DATABASE_ENGINES: readonly DatabaseEngine[] = ['postgres', 'redis', 'mongo', 'elastic']

/**
 * A query in the engine's own language. Placeholders are `{{name}}` in all of them, and a value never becomes part
 * of the query's text:
 *
 * - `postgres`: one SQL statement; placeholders become bound parameters.
 * - `redis`: one command, as a line (`HGETALL user:1`) or a list of its arguments. A placeholder may be part of an
 *   argument (`user:{{id}}`): an argument stays one argument.
 * - `mongo`: `{ collection, find | aggregate | count | distinct, … }`; a placeholder is a whole value.
 * - `elastic`: `{ index, body }` (a search) or `{ esql }`; a placeholder is a whole value.
 */
export type DatabaseQuery = Json

/** Types of a saved query's parameters. Dates and datetimes travel as ISO strings. */
export type ParamType = 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'datetime' | 'string[]' | 'number[]'
export const PARAM_TYPES: readonly ParamType[] = [
  'string',
  'number',
  'integer',
  'boolean',
  'date',
  'datetime',
  'string[]',
  'number[]',
]

/** A checked value for a placeholder. `null`: an optional parameter that wasn't given. */
export interface BoundParam {
  type: ParamType
  value: string | number | boolean | string[] | number[] | null
}
export type BoundParams = Record<string, BoundParam>

export interface QueryLimits {
  /** Rows returned at most; more sets `truncated`. */
  maxRows: number
  /** Bytes of rows (as JSON) at most; more sets `truncated`. */
  maxBytes: number
  timeoutMs: number
  signal?: AbortSignal
}

export interface QueryInput extends QueryLimits {
  query: DatabaseQuery
  params?: BoundParams
}

export interface ResultColumn {
  name: string
  /** The engine's name for the type, when it has one (`timestamptz`, `int8`). */
  type?: string
}

/** Every engine answers with a table, so what shows it (a tool, a chart) needn't know the engine. */
export interface QueryResult {
  columns: ResultColumn[]
  /** One list of values per row, in the columns' order. */
  rows: Json[][]
  /** Whether rows were left out (`maxRows`, `maxBytes`). */
  truncated: boolean
}

export interface SchemaInput {
  /** One table, collection, index or key: its details. Without it, the list. */
  name?: string
  /** Keeps the names that contain this (redis: a key pattern). */
  search?: string
  timeoutMs: number
  signal?: AbortSignal
}

export interface SchemaField {
  name: string
  type: string
  /** What else is known: `not null`, a comment, how often it's there. */
  note?: string
}

export interface SchemaItem {
  /** As a query names it (`public.orders`, a collection, an index, a key pattern). */
  name: string
  /** `table`, `view`, `hypertable`, `collection`, `index`, `keys`, … */
  kind: string
  /** Rows, documents or keys, estimated when counting would be slow. */
  count?: number
  description?: string
  fields?: SchemaField[]
  /** Index definitions, one line each. */
  indexes?: string[]
}

export interface DatabaseSchema {
  items: SchemaItem[]
  /** Whether items were left out. */
  truncated: boolean
}

/** What a connection found out about itself: shown to the admin who sets it up. */
export interface DatabaseCheck {
  /** Product and version, e.g. `PostgreSQL 17.2, TimescaleDB 2.19`. */
  version: string
  /**
   * Whether the login itself can only read: `null` when the engine doesn't say. A login that may write (`false`) isn't
   * accepted for an employee (`@mp/databases`); the adapter refuses writes either way.
   */
  readOnly: boolean | null
  /** What to fix, in sentences for a person. */
  warnings: string[]
}

/**
 * One database, read-only. Errors are typed: `ValidationError` for a query the database refuses (a wrong column),
 * `DeniedError` for one that isn't a read, `LimitError` for one that ran out of time, `UnavailableError` when the
 * database can't be reached or refuses the login. Messages never hold the connection URL or its password.
 */
export interface DatabaseConnection {
  /** Connects and looks at what the login may do. Refuses (`DeniedError`) a login too powerful to be made read-only. */
  check(): Promise<DatabaseCheck>
  schema(input: SchemaInput): Promise<DatabaseSchema>
  query(input: QueryInput): Promise<QueryResult>
  close(): Promise<void>
}

export interface DatabaseAdapter {
  readonly engine: DatabaseEngine
  /** Where a URL points without its credentials (`db.internal:5432/shop`). Throws `ValidationError` for a bad URL. */
  target(url: string): string
  /** Makes a connection. Connects on first use; `target` has accepted the URL. */
  connect(url: string): DatabaseConnection
}
