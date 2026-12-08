# @mp/apps

Apps (docs/spec.md "Apps"): small server apps an employee deploys, Heroku-like. Each runs in its own container, has a
stable address (`https://<name>.<APPS_DOMAIN>/`), releases with rollback, a persistent disk, and sleeps when nobody
uses it. Serving (the apps origin, cookies, the bounce, the "Starting…" page) is in `@mp/server` (`src/apps`).

## Where things are

- **Records**: `app` (`app_`, key: its name: owner employee, requester, source, image or Dockerfile, start command,
  port, health path, env, secret **names**, limits, idle minutes, always-on, network, sharing, status, the current
  release and container) and `app_release` (`apr_`, key `<app id>:<n>`: the source and the commit it resolved to, the
  snapshot's hash, size and file count, how it starts, its log, its status: `building`, `ready`, `current`,
  `previous`, `failed`).
- **Snapshots**: a `FileStorage` (the files volume) under the owner `apps`, at `/<app id>/<release id>/<path>`. A
  release never changes when the employee's files or the branch move on.
- **Containers**: one per running app, through the `ContainerRuntime`: the snapshot copied to `/app`, the start
  command under the start supervisor (`@mp/containers` `start.ts`), the port exposed (reached like a preview), limits,
  the network decided when it was deployed, secrets as environment variables (resolved at every start, never stored),
  and the persistent volume `app-<id>` at `/data` (`EnvSpec.persistentVolumes`), which survives sleeps and releases
  and goes with the app.

## API

`createApps({ records, storage, files?, runtime, clock?, bus?, logger?, config?, readGit?, secretValues?, probe?, isAncestor? })`
registers the kinds and returns `Apps`:

- `deploy({ name, employeeId, source?, image?, dockerfile?, start?, port?, healthPath?, env?, secrets?, limits?,
  idleMinutes?, network?, sharing?, requesterId?, sessionId?, runId?, callKey?, by })`: a new app or a new release of
  one of the employee's own. Snapshot, start a new container, wait until it answers on its port (or `healthPath`),
  switch, stop the old one. On failure the old release keeps serving and the new one is `failed` with its log. One
  deploy at a time per app (a claim on the record); a retried `callKey` returns the release it made.
- `autoDeploy({ appId, commit, trigger })`: deploy on push. The commit waits on the app (`deployQueued`; a newer push
  replaces it), is deduplicated, never older than the release serving (`isAncestor`), and is deployed through the
  same release path, one deploy at a time across instances (taking it claims the deploy slot in one compare-and-swap).
  `APP_AUTO_DEPLOYED` on the bus says how each ended.
- `setConfig(id, { set?, unset?, secret? }, by, o?)` and `allowConfig(id, name, by)`: config vars. Plain ones are
  `env`; secret ones are values in `deps.configSecrets` (the secret store, scope `app`), never in a record, injected
  and masked when a container starts. A maintainer's secret var is pending (never injected, `APP_CONFIG_PENDING` on
  the bus) until the owner or an admin allows it; `o.allowed` names ones the caller vouches for.
- `rollback(id, version, by)`, `restart(id, by)`, `sleep(id)`, `wake(id)`: wake claims the start with
  compare-and-swap on the record, so concurrent requests on any number of instances start one container.
- `touch(id)` (a request: flushed at most once a minute), `target(app)`, `keep()` (every minute where the workers
  run: dead containers → sleeping, idle apps sleep, always-on apps start, stale claims and orphaned containers go).
- `settings`, `share`, `setSharing`, `requestPublic`, `approvePublic`, `revokePublic`, `logs`, `delete`.
- `canView`, `canManage`, `isPublic`, `url`.

`APPS_MAX_RUNNING` (`config.maxRunning`) caps running apps: starting one more puts the least recently used to sleep,
never an always-on one.

## Tests

`test/apps.test.ts`, with the fake runtime, memory store and storage: deploy, failed releases, rollback, idle sleep
and wake, the disk across releases, concurrent wakes across instances, always-on after a restart, the running cap,
secrets never stored, access and public apps.
