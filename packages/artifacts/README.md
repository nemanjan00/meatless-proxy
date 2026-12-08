# @mp/artifacts

Shareable artifacts (docs/spec.md#artifacts): pages, reports and files an employee publishes to be opened by link.
Each version is immutable. The serving (tokens, the artifact origin, CSP) is in `@mp/server` (`src/artifacts`).

## Where things are

- **Records**: `artifact` (`art_`: title, kind, owner employee, session and run, the person it was for, the current
  version, sharing, the public link), `artifact_version` (`arv_`, key `<artifact id>:<n>`: entry, a manifest of files
  with sizes, types and sha256, where it came from) and `artifact_sharing` (`ash_`: each change to who sees it).
- **Bytes**: a `FileStorage` (the files volume) under the owner `artifacts`, at `/<artifact id>/<version record id>/<path>`,
  apart from employees' files: publishing copies them out of the employee's filesystem, so later changes to its files
  never change a version. Like chat attachments, nothing of the bytes is in the database.

## API

`createArtifacts({ records, storage, files, clock?, bus?, logger?, limits?, publicLinks?, publicUrl? })` registers the
kinds and returns `Artifacts`:

- `publish({ employeeId, id?, title?, description?, html? | markdown? | path?, files?, entry?, sessionId?, runId?,
  requesterId?, callKey? })`: a new artifact, or a new version of one of the employee's own. `path` is a file or a
  directory of its filesystem (`/work/files/…` works); `files` adds supporting files (`path` or `{ path, as }`). A
  retried `callKey` returns the version it made; concurrent versions land one after the other (unique version keys,
  compare-and-swap on the artifact). Limits: 25 MB per version, 10 MB per file, 200 files (`limits`).
- `get`, `require`, `list({ ownerEmployeeId?, sessionId?, text? })`, `versions(id)`, `version(id, n?)`,
  `readFile(version, path)`.
- `share(id, { add?, remove? }, by)`, `setSharing(id, next, by)`, `history(id)`: people, channels, `company`; every
  change recorded.
- `requestPublic`, `approvePublic` (an admin; a new random secret), `revokePublic`, `byPublicToken`: only with
  `publicLinks`.
- `canView(artifact, viewer, { inChannel })` (admins, the person it was for, people and channel members it's shared
  with, everyone with `company`), `canManage` (admins and the person it was for), `isPublic`, `link(id)`.
- `renderMarkdownPage`, `renderTablePage` (CSV/TSV, first 5,000 rows), `renderFilePage`: static pages, no script,
  everything from the content escaped.

Bus: `artifact.changed` (`{ artifactId, ownerEmployeeId, op }`) on create, version, sharing and delete.

Tests: `test/artifacts.test.ts` (publishing, versions, races, limits, access, sharing, public links) and
`test/render.test.ts`.
