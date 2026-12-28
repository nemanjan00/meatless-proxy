# @mp/database-postgres

Postgres and TimescaleDB.

Adapter for `@mp/database`. Each query is one statement (a cursor, so the extended protocol) in a `read only`
transaction that is rolled back, with `statement_timeout` set and `discard all` after. `check()` refuses superusers and
roles that reach the server's files or programs: a read-only transaction doesn't hold those back.

Tests need a superuser's `DATABASE_URL`, or `TIMESCALE_TEST_URL` to test hypertables too.
