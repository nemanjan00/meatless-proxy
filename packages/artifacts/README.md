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

- `publish({ employeeId, id?, title?, description?, type?, content? | html? | markdown? | path?, options?,
  capabilities?, sharing?, files?, entry?, sessionId?, runId?, requesterId?, callKey? })`: a new artifact, or a new
  version of one of the employee's own. `type` (`doc`, `data`, `sheet`, `slides`, `form`, aliases like `dashboard`)
  goes through `prepareTemplate`; `capabilities` through `normalizeCapabilities`; `sharing` is a new artifact's first
  audience (where it was asked). `_kit/` and `_mp/` are reserved. `path` is a file or a
  directory of its filesystem (`/work/files/…` works); `files` adds supporting files (`path` or `{ path, as }`). A
  retried `callKey` returns the version it made; concurrent versions land one after the other (unique version keys,
  compare-and-swap on the artifact). Limits: 25 MB per version, 10 MB per file, 200 files (`limits`).
- `get`, `require`, `list({ ownerEmployeeId?, sessionId?, text? })`, `versions(id)`, `version(id, n?)`,
  `readFile(version, path)`.
- `share(id, { add?, remove? }, by)`, `setSharing(id, next, by)`, `history(id)`: people, channels, `company`; every
  change recorded.
- `requestPublic`, `approvePublic` (an admin; a new random secret), `revokePublic`, `byPublicToken`: only with
  `publicLinks`.
- `canView(artifact, viewer, { inChannel, inSlackChannel? })` (admins, the person it was for, people and channel members
  it's shared with, Slack channel members through the pluggable check, everyone with `company`), `canManage` (admins and the person it was for), `isPublic`, `link(id)`.
- `renderMarkdownPage`, `renderTablePage` (CSV/TSV, first 5,000 rows), `renderFilePage`: kit pages, everything from
  the content escaped.
- **Types** (`src/templates`, docs/spec.md#artifact-types): `prepareTemplate(type, { content, fileName?, options? })`
  checks the employee's data and returns the entry file (`index.md`, `data.json`, `sheet.json`, `slides.md`,
  `form.json`) and the capabilities the type needs; `renderTemplatePage(kind, source, ctx)` makes the page at serve
  time (the kit's scripts only, the data as inert JSON); `wrapHtmlPage` gives body-only HTML the skeleton and adds the
  SDK when capabilities are declared. `src/guide.ts` holds `ARTIFACT_GUIDE` (the employee's `artifacts.guide`).
- **The design kit** (`kit/`, `src/kit.ts`, docs/spec.md#design-kit): `kitAsset(name)` serves `kit.css`, `kit.js`
  (`window.kit`), `sdk.js` (`window.vegan`), `echarts.js`, the fonts and `LICENSES.txt` under every version's `_kit/`.
- **The runtime** (`src/runtime.ts`, docs/spec.md#artifact-runtime): `artifacts.runtime.call(artifact, caller, rpc)`
  for `db.*`, `viewer.*`, `files.*` and `ask.*`, with the declared rules and limits (64 KB a document, 5,000 a
  collection, 20 MB an artifact; files 10 MB each, 100 MB in all); `collections`, `allDocs`, `viewerEntries`,
  `uploads`, `readUpload`, `asks`, `answer`, `drop`. Records `artifact_doc`, `artifact_upload`, `artifact_ask`. Bus:
  `artifact.runtime` (`RuntimeChange`) after each write, with `notify` when the declaration asks to wake the session.

## Bundled third-party assets

Served from the artifact origin under `_kit/`, with their licence texts in `_kit/LICENSES.txt`. Each sits behind one
function of `kit/kit.js`, so it can be swapped:

| Asset | Used for | Licence | Adapter |
|-------|----------|---------|---------|
| Inter (`@fontsource-variable/inter`) | Text | SIL OFL 1.1 | `kit.css` `@font-face` |
| JetBrains Mono (`@fontsource/jetbrains-mono`) | Code | SIL OFL 1.1 | `kit.css` `@font-face` |
| Apache ECharts (`echarts`) | Charts in `data` pages and `kit.chart` | Apache 2.0 | `kit.chart` / `chartOption` |

The sheet grid, its formulas and its `.xlsx` writer, the slide deck and the forms are the kit's own code
(`bootSheet`, `bootSlides`, the form boot in `kit.js`). Planned swaps (Univer or another grid, SheetJS for `.xlsx`
import, reveal.js and Marp for slides, AG Grid for big read-only tables) need their packages installed first.

Bus: `artifact.changed` (`{ artifactId, ownerEmployeeId, op }`) on create, version, sharing and delete.

Tests: `test/artifacts.test.ts` (publishing, versions, races, limits, access, sharing, public links),
`test/render.test.ts`, `test/templates.test.ts` (each type), `test/kit.test.ts` (kit assets, tokens, `kit.js` and
`sdk.js` run in a VM) and `test/runtime.test.ts` (capabilities, rules, limits, attribution).
