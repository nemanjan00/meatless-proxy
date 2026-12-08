# @mp/secrets

The secrets port (L1): named secret variables, scoped resolution, redaction.

## API

- `SecretStore`: `set(name, value, scope, actor?)`, `delete` (idempotent), `list()` (metadata only, never values),
  `resolve(names, ctx)` (most specific scope wins: tool > project > employee > global; missing names left out).
- `SecretScope`, `SecretMeta`, `SecretContext`, `scopeKey(scope)`. A `requester` scope holds one person's
  secret for one employee (`employeeId: '*'`: any), resolved when the context names both (`requesterId`). An
  `app` scope holds an app's secret config vars, resolved only with `only: { type: 'app', id }`; `only` resolves
  exactly one scope of any type, with no fallback.
- `detectSecrets(text)`: key-shaped values in what people write (provider shapes, private key blocks, values
  assigned to secret names, random tokens after "token"/"api key"), each with a suggested name; conservative on
  ids, hashes, URLs and base64. `secretPlaceholder(name)`, `PLACEHOLDER_RE`, `replaceValues`, `uniqueName`.
- `@mp/secrets/fake`: `fakeKey(prefix, length, seed)` for tests, built at run time so the repo holds no
  key-shaped literal.
- `createRedactor(values, mask?)`: masks values (4+ characters, longest first) in strings and deeply in JSON.
- `memorySecretStore({ clock? })`: in-memory implementation.
- Helpers shared by implementations: `SECRET_NAME_RE`, `checkSecret`, `scopesFor(ctx)`, `compareMeta`.
- `@mp/secrets/contract`: `secretStoreContract(name, make)`, the vitest suite every implementation must pass.

## Tests

`test/secrets.test.ts` runs the contract against the memory store, plus scopes and the redactor.
`test/detect.test.ts`: the detector's positives and its negatives (ids, hashes, URLs, base64, prose, code).

## Replacing it

Implement `SecretStore` (see `@mp/secrets-store`), run `secretStoreContract` against it, switch the composition root.
