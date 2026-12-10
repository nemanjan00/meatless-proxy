# @mp/skills

Company-level, project-level and channel skills (`skill`, `skl_`): packaged playbooks the model sees by name and description
and loads on demand.

## API

`createSkills({ records })` registers the kind and returns:

- `create` (scope defaults to company; names are unique per scope, case-insensitive), `update`, `get`, `list({ scope })`, `remove`.
- Fields: `name`, `description`, `whenToUse?` (shown with the description), `body`, `scope`, `files?`, `enabled?`: `false`
  switches a skill off, so `available` and `load` leave it out (and a switched-off project skill no longer overrides the
  company one); `list` still returns it.
- Scopes: `{ type: 'company' }`, `{ type: 'project', projectId }`, or `{ type: 'channel', place }` with `place`
  `slack:<channel id>`, `telegram:<chat id>` or `chat:<harness channel id>` (`parseSkillPlace`, from `@mp/api`, checks it;
  `checkSkillScope` checks a whole scope). A channel skill may have `apply: 'always'` (its instructions given to every run
  working in the channel, see `@mp/stdlib` channel-skills.ts); only a channel skill may, and moving one out of its channel
  drops it. `list({ scope: { type: 'channel', place } })` lists one channel's.
- `available({ projectIds, places })`: company skills plus those projects' and places' skills, one per name. A channel skill
  overrides a project or company skill with the same name, a project skill a company one (`overrides` names what it
  replaced); between projects (or places), the first listed wins. Returns
  `{ id, name, description, whenToUse?, version, scope, apply?, overrides?, external? }`.
- `load(nameOrId, { projectIds, places })`: `{ skill, body, version, files }` resolved the same way, `NotFoundError` if not
  available. Record `version` with the session.

- A skill installed from a public source carries `source` (`SkillSource`: repo, path, ref, commitSha, treeSha, url,
  installedAt, contentHash, skillMdBlob, and `packPath` for a skill of a pack); `available` marks it `external` and `load`
  returns its `source`, so sessions get it marked as external content.
- `files` are `{ path, content }` (text written here) or `{ path, blob, size }` (any file, by sha-256 in a
  `SkillBlobStore`: `memorySkillBlobs()`, or `storageSkillBlobs(storage, owner)` over the files storage).
- Packs (`skill_pack`, `skp_`): `createPack`, `updatePack`, `getPack`, `listPacks`, `removePack` (with its skills). A pack
  skill has `pack: { id, dir }`; removing the last one removes the pack. `skillContentHash` tells local edits apart.

## The skill tree

`createSkillTree({ skills, storage, blobs, owner?, dir?, logger? })` (docs/spec.md "Skill folders") materializes every
enabled skill as a folder: `/<name>/` for company skills, `/<pack>/…` for packs (the repository structure, one SKILL.md per
skill), `/projects/<projectId>/<name>/` for project skills, `/channels/<integration>/<channel id>/<name>/` for channel skills
and packs (`skillScopeDir`), under the storage owner `SKILLS_TREE_OWNER` (`skills`); employees see it at `SKILLS_TREE_DIR`
(`/skills`). `planSkillTree(skills, packs)` is the pure layout (slugs per scope, `projects` and `channels`
reserved, unsafe paths dropped, `EXTERNAL.md` for installed content, the installed SKILL.md while unedited).

- `reconcile()`: writes what differs, deletes what no record wants; one run at a time, a call during a run gets one more run
  after it, and a run repeats while the records change under it (two quick edits end with the latest). Per-file errors are
  reported, the rest still syncs.
- `watch(bus)`: reconciles after every `record.changed` of a skill or pack. `folderOf(id)`, `describe(id)` (the folder, its
  files with sizes, capped at `SKILL_LISTING_MAX`, and a pack's root) for skills.load.
- `SkillTreeStorage` is the subset of `@mp/files`' `FileStorage` it needs (structural: the skills package doesn't import
  files).

## Public skill sources

`createSkillSources({ skills, fetcher, sources, clock })` (docs/spec.md "Public skill sources"): skills in public GitHub
repositories (folders with a `SKILL.md`), as `npx skills add owner/repo` installs them.

- `parseSourceRef` reads `owner/repo[@ref][/path]`, GitHub links and `npx skills add …` lines; `formatSourceRef` writes them.
- `index({ refresh })`: each configured source's skills (front matter, files, what's left out and why), cached for
  `SKILL_INDEX_TTL_MS` (1 h); `SKILL.md` files are cached by blob sha. `search`, `inspect` (any repository), `fetch` (content).
- Bounded by `DEFAULT_SKILL_SOURCE_LIMITS`: a file `SKILL_FILE_MAX_BYTES` (5 MiB), a skill or pack `SKILL_MAX_BYTES`
  (20 MiB) and `SKILL_MAX_FILES` (2,000), SKILL.md 512 KiB, 200 skills a source. Binary files are kept (as blobs, never
  shown); symlinks and submodules are left out.
- Duplicates: `collapseDuplicates` lists a skill shipped in several agents' folders (`skillKey` strips the agent folder,
  `AGENT_DIRS`) once: `.claude/`, then `.agents/`, then the shortest path.
- `install` stores a normal skill with its files (blobs) and `source`; with `pack: true`, every skill under the folder as a
  pack (`planPack` previews one); nothing runs. Updating a pack skill updates the whole pack (adds and removes skills). `status` compares the folder's tree sha
  with the source's (`updateAvailable`, `ignored`, `missing`) and the content hash (`modifiedLocally`); `cachedOnly` reads
  nothing. `diff` is what updating changes here (`diffLines`, `compactDiff`); `update` saves a new version (a local edit
  needs `confirm`); `ignore` skips the current change.
- `SkillSourceFetcher` is the port: `githubFetcher({ fetch, token })` reads the GitHub API (refs, trees; the token goes
  there only) and raw.githubusercontent.com (files), stopping at the limit (`readBounded`). Tests use `fakeSkillSource`.

## Tests

`test/skills.test.ts` with `memoryStore()`: validation, uniqueness, overriding, loading with versions and files, switching off,
extension fields. `test/sources.test.ts` with `fakeSkillSource`: refs, discovery, every limit, caching, unreadable sources,
install with provenance, update detection, diffs, the local-modification guard, ignoring, the GitHub fetcher with a fake
`fetch`. `test/tree.test.ts`: sync on create, edit, rename, switch-off and delete, project folders and slugs, reconcile from
the records (missing, changed, stray files, a fresh process), write errors, the bus, two racing edits and an edit landing
mid-sync, installed skills with binaries and EXTERNAL.md, packs (relative links resolving on disk, updates adding and
removing skills, the local-edit guard, taken names, switch-off, project packs), duplicate collapse and the limits.
`MP_LIVE_SKILLS=1` also reads anthropics/skills on GitHub.

## Replacing it

Same `SkillsService` interface and `skill` kind.
