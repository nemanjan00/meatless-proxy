# @mp/skills

Company-level and project-level skills (`skill`, `skl_`): packaged playbooks the model sees by name and description and
loads on demand.

## API

`createSkills({ records })` registers the kind and returns:

- `create` (scope defaults to company; names are unique per scope, case-insensitive), `update`, `get`, `list({ scope })`, `remove`.
- Fields: `name`, `description`, `whenToUse?` (shown with the description), `body`, `scope`, `files?`, `enabled?`: `false`
  switches a skill off, so `available` and `load` leave it out (and a switched-off project skill no longer overrides the
  company one); `list` still returns it.
- `available({ projectIds })`: company skills plus those projects' skills, one per name. A project skill overrides a company
  skill with the same name (`overrides` names the company skill); between projects, the first listed wins. Returns
  `{ id, name, description, whenToUse?, version, scope, overrides? }`.
- `load(nameOrId, { projectIds })`: `{ skill, body, version, files }` resolved the same way, `NotFoundError` if not available.
  Record `version` with the session.

- A skill installed from a public source carries `source` (`SkillSource`: repo, path, ref, commitSha, treeSha, url,
  installedAt, contentHash); `available` marks it `external` and `load` returns its `source`, so sessions get it marked as
  external content.

## Public skill sources

`createSkillSources({ skills, fetcher, sources, clock })` (docs/spec.md "Public skill sources"): skills in public GitHub
repositories (folders with a `SKILL.md`), as `npx skills add owner/repo` installs them.

- `parseSourceRef` reads `owner/repo[@ref][/path]`, GitHub links and `npx skills add …` lines; `formatSourceRef` writes them.
- `index({ refresh })`: each configured source's skills (front matter, files, what's left out and why), cached for
  `SKILL_INDEX_TTL_MS` (1 h); `SKILL.md` files are cached by blob sha. `search`, `inspect` (any repository), `fetch` (content).
- Bounded by `DEFAULT_SKILL_SOURCE_LIMITS`: SKILL.md 128 KiB, file 256 KiB, skill 1 MiB and 50 files, 200 skills a source.
  Symlinks, submodules and non-text files are left out.
- `install` stores a normal skill with its text files and `source`; nothing runs. `status` compares the folder's tree sha
  with the source's (`updateAvailable`, `ignored`, `missing`) and the content hash (`modifiedLocally`); `cachedOnly` reads
  nothing. `diff` is what updating changes here (`diffLines`, `compactDiff`); `update` saves a new version (a local edit
  needs `confirm`); `ignore` skips the current change.
- `SkillSourceFetcher` is the port: `githubFetcher({ fetch, token })` reads the GitHub API (refs, trees; the token goes
  there only) and raw.githubusercontent.com (files), stopping at the limit (`readBounded`). Tests use `fakeSkillSource`.

## Tests

`test/skills.test.ts` with `memoryStore()`: validation, uniqueness, overriding, loading with versions and files, switching off,
extension fields. `test/sources.test.ts` with `fakeSkillSource`: refs, discovery, every limit, caching, unreadable sources,
install with provenance, update detection, diffs, the local-modification guard, ignoring, the GitHub fetcher with a fake
`fetch`. `MP_LIVE_SKILLS=1` also reads anthropics/skills on GitHub.

## Replacing it

Same `SkillsService` interface and `skill` kind.
