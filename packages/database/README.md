# @mp/database

Database port.

The port for databases employees read (docs/spec.md "Databases"): Postgres, Redis, MongoDB, Elasticsearch.

- `DatabaseAdapter`: `target(url)` (where a URL points, without its login) and `connect(url)`.
- `DatabaseConnection`: `check()` (version, and whether the login can only read), `schema()`, `query()`, `close()`.
  Every engine answers with a table: `columns`, `rows`, `truncated`.
- Placeholders are `{{name}}` in every engine's language: `bindText` (bound markers), `fillJson` (whole values only),
  `fillArgument` (one argument of a protocol that keeps arguments apart).
- `fakeDatabaseAdapter({ tables })` for tests.
- `databaseContract(name, setup)` from `@mp/database/contract`: every adapter passes it against a real server, with a
  login that may write, so the adapter's own refusals are what is tested.
