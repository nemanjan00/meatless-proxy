# @mp/database-redis

Redis and Valkey.

Adapter for `@mp/database`. One command a query, from the allowlist in `src/commands.ts`. Collections over 10,000 items
are refused unless the command reads a part. `check()` finds out whether the login may write by deleting a random key
that doesn't exist. Tests need `REDIS_URL`.
