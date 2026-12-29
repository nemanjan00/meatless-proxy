# @mp/databases

Databases an employee reads.

Records and rules on top of `@mp/database` (docs/spec.md "Databases"):

- `employee_database` (`edb_`, key `<employee>:<name>`): a database an admin gave one employee. Its URL is in the secret
  store, in a scope only this package resolves. A login that may write is refused, when added and on each new connection.
- `saved_query` (`sqr_`, key `<employee>:<name>`): a query with typed parameters, run once before it is kept.

`createDatabases({ records, secrets, adapters, clock, logger, bus? })` returns `Databases`: `list`, `create`, `update`,
`check`, `remove`, `schema`, `query`, and `queries.search`, `get`, `save`, `run`, `remove`, and `runCopy` for the copies
published artifacts keep. Connections open on first use and are
shared; a new URL or a removed database closes its connection.
