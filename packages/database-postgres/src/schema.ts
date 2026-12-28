import type { DatabaseSchema, SchemaInput, SchemaItem } from '@mp/database'
import type pg from 'pg'

/** Tables listed at most. */
const LIST_LIMIT = 300

const KINDS: Record<string, string> = { r: 'table', p: 'table', v: 'view', m: 'materialized view', f: 'foreign table' }

/** Tables and views the login may read, without the system's, partitions, and Timescale's chunks. */
const RELATIONS = `
  select c.oid, n.nspname as schema, c.relname as name, c.relkind as kind, c.reltuples::float8 as estimate,
         obj_description(c.oid, 'pg_class') as description
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
    and n.nspname !~ '^(pg_|_timescaledb_|timescaledb_)' and n.nspname <> 'information_schema'
    and has_schema_privilege(n.oid, 'usage') and has_table_privilege(c.oid, 'select')`

interface Relation {
  oid: number
  schema: string
  name: string
  kind: string
  estimate: number
  description: string | null
}

async function hypertables(client: pg.ClientBase): Promise<Set<string>> {
  const { rows } = await client.query(
    "select 1 from pg_views where schemaname = 'timescaledb_information' and viewname = 'hypertables'",
  )
  if (!rows.length) return new Set()
  const r = await client.query(
    'select hypertable_schema as schema, hypertable_name as name from timescaledb_information.hypertables',
  )
  return new Set(r.rows.map((h) => `${h.schema}.${h.name}`))
}

const itemOf = (r: Relation, hyper: Set<string>): SchemaItem => {
  const name = `${r.schema}.${r.name}`
  return {
    name,
    kind: hyper.has(name) ? 'hypertable' : (KINDS[r.kind] ?? r.kind),
    // Never analyzed, a view, or a hypertable (its rows are in its chunks): no estimate.
    ...(r.estimate > 0 ? { count: Math.round(r.estimate) } : {}),
    ...(r.description ? { description: r.description } : {}),
  }
}

async function details(client: pg.ClientBase, oid: number): Promise<Pick<SchemaItem, 'fields' | 'indexes'>> {
  const fields = await client.query(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as required,
            col_description(a.attrelid, a.attnum) as comment
     from pg_attribute a where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped
       and has_column_privilege(a.attrelid, a.attnum, 'select') order by a.attnum`,
    [oid],
  )
  const indexes = await client.query('select pg_get_indexdef(indexrelid) as line from pg_index where indrelid = $1', [oid])
  const keys = await client.query(
    "select pg_get_constraintdef(oid) as line from pg_constraint where conrelid = $1 and contype in ('p', 'f')",
    [oid],
  )
  return {
    fields: fields.rows.map((f) => {
      const note = [f.required ? 'not null' : '', f.comment ?? ''].filter(Boolean).join('; ')
      return { name: f.name, type: f.type, ...(note ? { note } : {}) }
    }),
    indexes: [...keys.rows, ...indexes.rows].map((r) => r.line),
  }
}

export async function readSchema(client: pg.ClientBase, input: SchemaInput): Promise<DatabaseSchema> {
  const hyper = await hypertables(client)
  if (input.name) {
    const { rows } = await client.query<Relation>(
      `${RELATIONS} and (c.relname = $1 or n.nspname || '.' || c.relname = $1) order by n.nspname <> 'public', 2 limit 5`,
      [input.name],
    )
    const items: SchemaItem[] = []
    for (const r of rows) items.push({ ...itemOf(r, hyper), ...(await details(client, r.oid)) })
    return { items, truncated: false }
  }
  const { rows } = await client.query<Relation>(
    `${RELATIONS} and ($1::text is null or strpos(lower(n.nspname || '.' || c.relname), lower($1)) > 0) order by 2, 3 limit $2`,
    [input.search ?? null, LIST_LIMIT + 1],
  )
  return { items: rows.slice(0, LIST_LIMIT).map((r) => itemOf(r, hyper)), truncated: rows.length > LIST_LIMIT }
}
