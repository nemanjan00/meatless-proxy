# @mp/database-mongo

MongoDB.

Adapter for `@mp/database`. Queries are JSON (Extended JSON for dates and ids): `find`, `aggregate`, `count` or
`distinct` on a `collection`, without stages that write or run JavaScript. Tests need `MONGO_TEST_URL`, an admin's.
