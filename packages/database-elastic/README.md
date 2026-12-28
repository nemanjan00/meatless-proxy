# @mp/database-elastic

Elasticsearch and OpenSearch.

Adapter for `@mp/database`, over `fetch`. Queries are `{ index, body }` (a search) or `{ esql }`. Aggregations become rows,
one per innermost bucket (`src/results.ts`). Tests need `ELASTIC_TEST_URL`, a superuser's.
