# @mp/stdlib

The model's standard library (layer L5): every built-in tool an employee can
call, the employee system prompt, and the built-in policy hooks. Tools are
thin handlers over the domain packages (sessions, chat, events, directory,
records/docs, memory, skills, files, checklists, usage) and the git and
container ports. Specs: [docs/spec.md](../../docs/spec.md) (every "Tool"
table), [docs/employee.md](../../docs/employee.md) (the rules in the prompt),
[docs/execution.md](../../docs/execution.md) (effect classes, waits, commits).

## API

- `registerStdlib(registry, deps: StdlibDeps): string[]` registers the tools
  and returns their names. `git.*` needs `deps.git`, `env.*` needs
  `deps.containers`, `code.*` needs `deps.sandbox` (`@mp/sandbox`),
  `projects.create_local` needs `deps.localProjects`, `projects.import_files`
  `deps.git` (and `localProjects.startDefaultBranch` to start an empty repository).
  `deps.defaultTimezone()` gives `time.now` the company timezone (default UTC).
- `employeePrompt({ employee, contact, procedures?, skills?, memories?, now })`:
  the system prompt (identity, personality, the employee rules, how to use the
  stdlib, skill names and descriptions). Only `now` varies. It lists no
  projects: those come per run (below), so an assignment never changes it.
- Procedure contexts (`procedure-context.ts`): `createProcedureContexts(registry, deps)` → `ProcedureContexts`:
  `ensure(procedureId, employeeId, { toolset? })` (the context, built the first time: the employee prompt and the
  procedure's entry, `procedureContextText`, with names for its owner and approvers and each approval's step;
  default toolset the employee's router context's; concurrent callers get one), `rebuild(procedureId, { employeeId? })`
  (a fresh context built the same way, the procedure pointed at it, the old one marked done), `state(procedure)`
  (`ready`, `stale` or `missing`: contexts record `meta.procedureDigest` of the fields they were built from;
  older ones are compared with the procedure's revisions) and `start(procedureId, { work?, requesterId?, actor })`
  (Run now: a fork, the checklist, links, a queued `manual` run). `procedures.run` uses `ensure`, and refuses an
  archived procedure. The server keeps one as `services.procedureContexts`.
- Channel skills (`channel-skills.ts`, docs/spec.md "Channel skills"): `placeOfSubject` / `placeOfEvent` (the channel
  part: `slack:<channel>`, `telegram:<chat>`, `chat:<channel>` for a harness thread), `placesOfSession` (its
  subscriptions, the places noted in `meta.channelPlaces` by `rememberPlaces`, then its fork ancestors'), `kit.placesOf`.
  `skills.list` and `skills.load` resolve with them (`for: #name` on a channel's). `channelSkillsEntry(deps, sessionId,
  { places, projectIds })`: the `system` entry listing the channel's skills with the always-applied instructions (meta
  `channelSkillsEntry`), null when the session's last one says the same (or there are none and never were); `kit.startRun`
  adds it to new sessions' runs, the server to router-started runs. `routerChannelSkillsEntry(deps, place)`: names and
  descriptions only, for a router run. `skills.propose_install` takes `channel` (`here` or a place) and `alwaysApply`.
- "Your projects" (`projects-entry.ts`): `currentProjects(directory, employeeId)`
  (the projects its AI contact is linked to: name, id, roles owner first,
  repository URLs, owner or `you`, who to ask, a one-line description), `projectsText(lines)`
  (deterministic; at most `MAX_LISTED_PROJECTS`, then a count; with none, to ask
  an admin), and `projectsEntry(deps, employeeId, sessionId?)`: the `system`
  entry for a new run (meta `projectsEntry`: the project ids), or null when the
  session's history already ends with the same list. `kit.startRun` adds it
  before the instruction of every new session, fork and review (not loop
  children, whose item stays last); the server adds it to router runs through
  the router's `runInput` hook. Who to ask (`projectAsk(directory, projectId)`,
  rendered by `askText`): the leads with their handles, else a human owner,
  else the human backups, else `NO_LEAD_TEXT` ("no lead set: ask the requester
  or an admin"); never an AI. `directory.get_project` returns `leads` and `ask`
  too, the prompt's Asking rules send project decisions to the lead, and the
  router's hand-offs name the project and its lead (`ROUTER_INSTRUCTIONS_VERSION` 6).
- `DEFAULT_TOOLSET` (every stdlib tool except reviewer-only ones),
  `REVIEWER_TOOLSET`, `REVIEWER_ONLY_TOOLS`.
- Tools on demand (`on-demand.ts`, docs/spec.md#tools-on-demand): `CORE_TOOLS`
  (offered from the start, including the most used integration tools),
  `ON_DEMAND_GROUPS` (the rest, by what they're for, with the line the prompt
  shows), `isOnDemandTool(name)`, `onDemandFor(toolset)` (undefined without
  `tools.load` in the toolset: everything offered; the server passes it to the
  runner's `onDemand`), `offeredTools(toolset, loaded)` and
  `onDemandPromptSection()`. `employeePrompt({ toolsOnDemand })` adds the
  section; `promptForEmployee` sets it from `config.toolsOnDemand` (default
  true; false also leaves `tools.*` unregistered).
- `registerPolicies(hooks, deps, config?)` on the runner hooks: checklist gate,
  docs maintenance, session document (off by default), commit on stop, the
  `git.push` tool gate, and response times (`responseTimes`, default on: a run
  a person's message started keeps `run.data.response`, set at its first model
  call, its first reply that reaches people and its end, after every other
  `afterRun` handler; `markReplied` is exported for answers the server posts
  for a run). Returns an unregister function.
- `registerUsagePolicies(hooks, deps)`: budgets (`beforeModelCall` pauses when
  `usage.checkBudget` fails, with the run's requester so per-requester budgets
  apply) and usage recording (`afterModelCall`).
- `registerRouterPolicies(hooks, deps, config?)`: the AI-to-AI streak limit on
  `router.beforeDeliver` (sessions and contacts of kind `ai` or `agent`, i.e. local agents, count as AI).
- Helpers: `nodeWorktreeFs()`, `safeRelPath()`, `branchFor()`, `trailersFor()`,
  `runEntries()`, `committedCode()`, `wroteDocs()`, constants
  (`AUTO_COMMIT_MESSAGE`, `NO_DOCS_PHRASE`, `DOCS_PATH`, `AI_STREAK_TOPIC`,
  `REVIEWER_PROMPT`, `ONCE_KIND`, `RESERVED_META`, `Roles`).

`StdlibDeps` additions beyond the original contract: `worktreeFs?` (file
access inside worktrees, default the local disk), `config.defaults.maxConcurrentSessions`, and
`sshKeyFor?(employeeId)` (the employee's `SSH_PRIVATE_KEY` secret, passed as per-call git auth).
`TaskSystemConfig` documents the shape of `employee.taskSystem` for real forks.

## Tools

| Namespace | Tools |
|-----------|-------|
| `sessions.*` | create, fork, loop, wait, follow_up, look_up, list, search (every word, in text, tool call arguments and results; the own session left out unless `includeThisSession`), tree, get, contents, save_metadata, link, unlink, save_template, commit, discard, rewind, offload, restore, compact, message, finish |
| `chat.*` | post, reply, read, search, create_channel, add_member, remove_member, archive, invite |
| `subscriptions.*` / `triggers.*` | subscribe, unsubscribe, list / list, create, update, disable |
| `directory.*` / `procedures.run` | find_contact, get_contact (with `learned` and `pendingSuggestions`), update_contact (role, team, manager and bio notes an employee learned, with a source: fills empty fields, suggests changes to set ones, refuses every other field and AI contacts; idempotent; not in router contexts), find_project, get_project, projects_of (without `contactId`: which projects you work on), find_procedure, get_procedure / run |
| `docs.*` / `memory.*` / `skills.*` / `fs.*` | list, read, search, write, write_chapter, backlinks / remember, recall, link, forget, verify / list, load (with `skillTree`: the skill's folder under `/skills`, its files, and a note on reading them and on scripts, per `skillScripts`) / list, read (`offset`/`limit` page text; binary files under `/skills` never inlined), write (`expiresIn` under `/tmp`, which expires), move, delete, share (all refused under the read-only `/skills`) |
| `checklist.*` | show, add_item, check, request_review, record_review (reviewer sessions only) |
| `git.*` | checkout (called again it never switches: a `ref` it can't apply gets a note pointing to `projects.read_file` and `env.up { repos }`), status (with a merge in progress and its conflicts, and a `behind` note when the base or the own remote branch moved: fetched at most every 5 minutes), diff, log, commit (`paths` for a partial commit; finishes a merge), push (refused during a merge; a rejected push points to `git.sync`), sync (fetch, merge the own remote branch then the base, never rebase; conflicts left in progress, `abort`), read_file, write_file, list_files |
| `projects.*` | create_local: a project on a repository the harness hosts (docs/spec.md#local-projects), the employee a member (`deps.localProjects.create`, once per call). branches, read_file, list_files: a local repository at any ref without a checkout (`deps.localProjects.branches` / `readFile` / `tree`); on the default branch, an empty result names the branches waiting for review; git host projects point to `mcp.gitlab.*`. No tool merges |
| `env.*` | up (with `repos` for several repositories in one environment, `{ project, ref }` a read-only copy of a branch; `restart`; `expose` ports for live previews, `desktop: true` for a virtual screen), exec, logs, preview, screenshot (the desktop as a PNG in the employee's files), capture (screenshots and a demo video of the app, for a merge request), down |
| `schedule.*` | create, list, update, cancel, run_now: scheduled tasks (docs/spec.md#scheduled-tasks). `create { instruction, at? \| in? \| every? \| cron?, timezone?, report?, session? }` reads times in the company time zone, creates the task's own session (employee prompt, full toolset, `requested_by`) and reports "here" by default (the conversation of the run, or the thread its session owns). `sessions.follow_up { in \| at, note }` leaves a note for the calling session. Routers get `schedule.list` only |
| `tools.*` | find (`{ query }`: tools of the session's toolset, allowed and visible, ranked by name, group and description, a line each with `loaded`; a name or pattern matches exactly; no match lists the groups), load (`{ names }`, names or patterns: on-demand tools added to `meta.loadedTools`, which `sessions.save_metadata` can't touch; `alreadyLoaded`, `unknown`). Forks and loop children inherit the loaded tools. Not registered with `config.toolsOnDemand: false`; never in router toolsets |
| `employees.*`, `proposals.status` | The employee-setup tools (docs/spec.md#proposals), **opt-in**: only an employee whose allow list names `employees.*` and `proposals.*` has them (the HR preset), never one on `**`. list, get: employees without secrets, keys or router internals (an allow-list of fields). propose (`{ name, role, description, instructions, summary, … }`) and propose_change (`{ employee, …fields to set, summary }`, never the caller itself, never a rename): a `proposal` record (`type` `employee.new` / `employee.change`), capped by what the requester may grant (`capEmployeeSetup`: the rest is `held`), refused for viewers, AIs, deactivated people and work with no requester; a field naming a secret or a value that looks like a token is refused; the session subscribes to `{ mp, <proposal id> }` and hears the decision. `proposals.status` shows the caller's own; in a shared session (`sessionPersonFor` names its person: an assistant conversation) only that person's, and none when the person is unknown. Routers keep list, get and status |
| `time.now` | the current time `{ iso, local, timezone, weekday, unix }`, in the company timezone or an IANA one asked for (an unknown one is an error naming an example) |
| `web.fetch` | `{ url, summarize?, max_chars?, offset? }`: a page as readable text (HTML converted; JSON and text as they are), paged by `offset`; `summarize: true` or a question gives a summary or an answer instead (`deps.summarize`, one model call). Follows the employee's network setting like environments, never reaches private addresses (`fetchPublic`; `deps.webFetch` replaces it in tests). Not in router toolsets |
| `code.*` | run (`{ language: 'python' \| 'node', code, timeoutMs?, fresh?, allowWrites? }`, stateful per session, files at `/work/files`, the session's tools as `tools` in the code), reset |

Notes on behaviour:

- **Isolation.** Tools only touch the calling employee's sessions, triggers
  and memories; anything else is reported as not found.
- **Effect classes.** Reads are `read`. Writes to the harness's own state are
  `idempotent`: either naturally (set metadata, subscribe, write a chapter,
  commit a clean worktree) or through a per-call record (`stdlib_once`,
  keyed by the call's idempotency key) that makes a retried
  `sessions.create`/`fork`, `procedures.run`, `chat.post`/`reply`/`invite`/
  `create_channel`, `docs.write`, `checklist.add_item`/`request_review` return
  the first result. A crash between the effect and that record can repeat the
  effect once; that's accepted for harness-internal state. `sessions.loop`
  (which may create tasks in an outside task system), `sessions.save_template`,
  `triggers.create`, `env.exec` and `code.run` are `non_idempotent`
  (`code.reset` is `idempotent`, `time.now` is `read`).
- **Network.** `env.up` takes its network from `networkFor({ network,
  projectAllow, fallback, direct })`: the employee's `network` setting (`none`,
  `project` by default, `{ allow }` intersected with a project's list, or
  `direct`), the project's list, else `config.defaultEgress`. `direct` is
  never narrowed by the project (its list only applies to the proxy); with
  `config.directNetwork: false` (`DOCKER_DIRECT_NETWORK=false`) it is no
  network, with a reason. `env.up { egress }` can only narrow: fewer hosts,
  or a direct network to proxied hosts, never to direct. The result's
  `network` is `{ via: 'proxy', allow, note }`, `{ via: 'direct', note:
  DIRECT_NOTE }` (`'unrestricted network, not logged'`, on
  `EnvSpec.direct: { network: directNetworkName(<handle>) }`, i.e.
  `<handle>-direct`, one per employee) or `{ via: 'none', reason }` saying
  why and what to ask an admin for. The session meta keeps what the
  environment started with (`meta.env.network`, `networkKey`, `projectId`):
  a running environment keeps it, and `env.up` says when the setting has
  changed since (`env.down`, then `env.up`, to use the new one).
- **Time.** The prompt says that every message carries when it arrived (the
  router stamps event headers) and to call `time.now` for the time now; the
  prompt itself holds no clock time beyond the session's start, so its cached
  prefix never changes. `time.now` and `code.*` are in router toolsets too.
- **Images** (`src/tools/images.ts`). `image.view { attachment? | path? }`
  returns `{ output, images: [ImageRef] }`: a reference with the sha256, never
  the bytes, which the runner loads for each request. Attachments only of
  messages in channels the employee sees (`employeeSeesChannel`: named
  channels, and DMs the employee, its contact or one of its sessions is in);
  files through `files.forEmployee`, so shares apply. It is tagged `vision`:
  without `deps.vision.enabled` the runner doesn't offer it, and it answers
  "this model can't see images". It reports the size the model gets
  (`shownAs` when a PNG is downscaled to `vision.maxSide`) and refuses images
  over `vision.maxBytes`, and file attachments (pointing at
  `chat.attachment_text`). `chat.post` and `chat.reply` take `attachments:
  [{ path }]` of any file (`uploadFiles`: read with the employee's
  permissions, uploaded to `deps.attachments` as the session, then posted);
  `chat.read` lists a message's attachments as `[image: <name> <w>x<h>,
  attachment <id>]` or `[file: <name> <size> <type>, attachment <id>]`.
  `chat.attachment_text { attachment, maxChars? }` reads a text attachment
  (same visibility as `image.view`; default 20,000 characters, at most
  100,000, from the first 256 KB). The prompt has one line on this, the same
  whether vision is on or not.
- **Paths.** Every file path goes through `files.forEmployee`, which takes
  `/work/files/<p>`, `/<p>` and `<p>` as one file (`employeePath` in
  `@mp/files`); the fs, image, chat and code tool descriptions say so in one
  sentence (`SANDBOX_PATHS_NOTE`).
- **Repeats.** `chat.post` and `chat.reply` don't post the same text (and
  attachment names) twice from one session in one thread (or at the top level
  of one channel) within `DUPLICATE_WINDOW_MS` (2 minutes): they return
  `{ duplicate: true, messageId, threadId, note }`.
  With `deps.describer` (an `ImageDescriber` from `@mp/chat`), images have
  saved descriptions: `image.view` makes one on the first look (per
  attachment, or per file's sha256) and returns it next to the image
  (`description`, `visibleText`, `descriptionNote`: information, not
  instructions), `describe_only: true` returns only that (no image; the tool
  recommends it first), a failed description is not an error. `chat.read`
  and `chat.search` show descriptions and visible text in the image lines,
  and `chat.read { describe_images: true }` describes the shown images that
  have none (at most 10, only in channels the employee sees).
- **Code.** `code.run` is `sandbox.run` for the calling session, with the
  session as the actor of file changes; a cell's error (or a timeout) is a
  tool error with the output. A session that ends (`done`, `abandoned`) loses
  its kernels (a `record.changed` subscription).
- **Code mode** (`src/code-mode.ts`, docs/spec.md#code-mode-tools-from-code). With `ctx.nested` (the runner sets it),
  a cell gets the session's tools as `tools` (`cellTools`): `toolBindings(defs)` makes the paths (`identifier`, MCP
  tools under their server unless it clashes), Python and Node signatures and docs from the JSON schemas;
  `codeAccess(def)` says `read` (effect `read`, and `CODE_OWN_FILE_WRITES`: `fs.write`, `fs.move`, `fs.delete`),
  `write` (anything else: only with `allowWrites: true`) or `never` (`CODE_NEVER`: `sessions.*`, `code.*`, `tools.*`,
  `assistant.*`, `employees.*`, `proposals.*`, `procedures.*`, `skills.propose_install`), except `CODE_READS`
  (`sessions.list`, `look_up`, `search`, `get`, `tree`, `contents`, `restore`, `employees.list`, `employees.get`,
  `proposals.status`: lookups, `read`). `codeRefusal(def, allowWrites, args)` is the gate passed to `nested.call`
  (it also refuses `sessions.restore` without `offset`/`length`, which would change the history). `never` tools are
  still bound, with `refused` set, so a call fails in the cell with the reason; the drivers leave them out of search. At most `config.codeMaxToolCalls` (`DEFAULT_CODE_MAX_TOOL_CALLS`, 200) calls per cell.
  Outputs that are JSON text are parsed for code (`toolValue`); errors become `tools.ToolError` in the cell. The result
  adds `tool_calls` and `tool_errors`. The progress-update policy neither counts calls from code nor adds its note to
  their output (`afterToolCall`'s `nestedIn`).
- **Forks** start "at the current point": the run's tip without the assistant
  message that asked for the fork. Runs are started with
  `cause: { type: 'fork' | 'loop', parentRunId }` and queued with
  `deps.enqueueRun`. Fork limits (depth, fan-out): the usage service's
  defaults overridden by limit records (`usage.limits.effective`), then
  `config.defaults`. Runs working at once aren't refused at fork time: the
  runner holds extra runs in the queue.
- **`sessions.wait`** answers right away when the runs are already done;
  otherwise it returns a `suspend` control signal. With `delivery: true`
  (instead of `runIds`) it suspends on a `delivery` wait: the next reply or
  event delivered to the session wakes the run (e.g. the answer to
  `mcp.slack.ask`), or the optional timeout. Only a continuing run can; an
  ephemeral one is told to end its turn instead.
- **Real forks** (`sessions.loop` with `realTasks`) call the tool named in
  `employee.taskSystem` (`tool`, or `server` + `createTool`) once per item,
  then subscribe each child to its task. Without that config it's an error.
- **Evidence** for `checklist.check` can be tool call ids (what the model
  sees), event ids or entry ids; they're resolved to entries of the run. A
  result that was offloaded counts through its pointer.
- **Context tools** name history points the way the model sees them: a tool
  call id (every tool result starts with `[call <id>]`) or an entry id.
  `sessions.rewind { from, to, summary }` collapses the stretch from `from`'s
  turn through `to`'s results into the summary and keeps everything after it
  (in the current turn, up to `to`'s own result: later calls, rewind's
  included, stay); the result gives the stretch (from, to, entries, tool
  calls), the entries kept, the context before and after, a reminder for the
  summary, and for an ephemeral run that the change lasts only for the run.
  With only `from` (or the older `toEntry`) it jumps back, continuing after
  that turn's last result (a turn stays whole; not into the current turn);
  `sessions.offload { entryId }` with a call id offloads its result, and the
  pointer names the original entry. `sessions.restore { entryId }` takes the
  original entry id, the pointer id or the call id: with `offset`/`length` it
  returns that piece of the original text (at most 20,000 characters, any
  entry of this session or its fork tree, e.g. one inside a collapsed stretch)
  and changes nothing; without them it puts an offloaded original back (only
  those: anything else points to `sessions.contents` and `sessions.search`).
  The runner's oversized-result pointers tell the model to use it that way.
  `sessions.contents` lists every collapse, jump back, compaction, run summary
  and offload on the current path (entry range from the summary's meta, size,
  first line, a ready call); `item` lists one stretch's entries with
  `sessions.restore { entryId, offset: 0 }` calls (`src/tools/session-contents.ts`).
- **Outcomes and who asked** (`src/session-outcomes.ts`, docs/spec.md#outcomes-and-who-asked):
  `sessions.get` lists recent runs newest first (`runs`, default 10, at most 50;
  `runsOffset`; `moreRuns` says how to page) with `requestedBy` (name and
  handles), `request` (the causing event's text, else the run's first user
  entry), `outcome`, `result`, `laterRequests` and `waitingFor`.
  `sessions.get`, `list` and `tree` add the session's outcome: `lastOutcome`,
  `produced` (GitLab MR subscriptions, MR URLs in run outputs, and
  `meta.produced`, which `git.push` and `fs.share` write; reserved), `document`
  (its first line) and `waitingFor` (suspended or paused runs, local branch
  subscriptions still ahead of the default branch via `localProjects.branches`,
  GitLab MR subscriptions). The server uses `sessionOutcome` for the web UI.
- **Structured results**: `sessions.finish { output, result? }` puts `result`
  (a JSON object, at most 20,000 characters) on the end signal; the runner
  stores it on the run (`RunResult.result`) and `sessions.wait` returns it as is.
- **Reviews** run in a new session (not a fork) with `REVIEWER_TOOLSET`; the
  reviewer is recorded in both sessions' meta (`reviews`, `reviewFor`), and
  only that session may call `checklist.record_review`.
- **Git**: worktrees at `<worktreesRoot>/<sessionId>/<mirrorKey>` on branch
  `<employee.git.branchPrefix || 'mp/<employee slug>'>/<session slug>`, recorded
  in `session.meta.worktrees`. Commits carry `Session:` and `Requested-by:`
  trailers. Pushes go through `assertPushAllowed` with `config.pushPolicy`'s protected branches, then `ownsBranch`: only a
  checkout's branch or a name the project's `branchPattern` (else the employee's `git.branchPrefix`, else
  `mp/{employee}/{slug}`) gives this employee; `branchFor(employee, slug, project?)` names new checkouts.
  `git.checkout` (fetch, worktree) and `git.push` pass `{ sshPrivateKey }` from
  `deps.sshKeyFor(employeeId)` when it returns a key, else no auth. A local
  repository (`local:<slug>`) gets no auth; `git.push` to one says a person
  merges it in the web UI and subscribes the session to the branch
  (`localBranchSubject`, types `branch.*`: `branch.merged`, `branch.deleted`).
- **Environments**: `env.up` names the environment `envNameFor(<employee slug>,
  <session slug>)` (`[a-z0-9-]`, at most `MAX_ENV_NAME` = 40 characters, cut with
  a 6-hex hash suffix), so Docker names are `mp-<employee>-<session>-…` and stay
  under 63 characters; labels `mp.employee` and `mp.session`. Its egress
  allowlist is the `egress` of the checkout's project (else the session's first
  linked project); the tool's `egress` argument can only narrow it (every entry
  must be covered by the project list, `egressEntryCovered`). No project list
  means no network. `expose: [5173]` lists ports the app serves as live
  previews: they go to the runtime (`EnvSpec.expose`) and the session meta
  (`meta.env.expose`). `env.preview { port? }` returns the harness UI link to
  the session's Preview tab (`previewLink(sessionId, port)`,
  `/sessions/<id>?tab=preview&port=<port>`), never a token: the UI mints tokens
  for whoever signed in opens it. `desktop: true` asks the runtime for a desktop
  (`EnvSpec.desktop`, refused when `features().desktop` is off) and returns
  `desktop: { url: desktopLink(sessionId), display: ':99', note }`;
  `env.screenshot { path? }` saves the screen to `/screenshots/<env>-<time>.png`
  (or `path`) in the employee's files for `image.view`. `env.capture { port,
  path?, steps?, screenshots?, video?, viewport?, name? }` (with
  `deps.envCapture`, `@mp/screenshots`' `createEnvCapturer`) records the
  environment's app from a browser on its network: PNG screenshots, a WebM
  video and `steps.json` under `/captures/<date>-<name>/`, a failed step named
  with its screenshot. It is in `CODE_OWN_FILE_WRITES`. With `config.filesDir`
  (the server's `FILES_DIR`), every environment mounts the employee's own files
  at `/files` (`FILES_MOUNT`), and with the skill tree on (`files.skillsOwner`)
  `<filesDir>/skills` read-only at `/skills` (`SKILLS_MOUNT`, meta `skills: true`). The session meta records what the Environments
  page shows (`image`, `profile`, `desktop`, `checkouts`, `services`), and the
  bus hears `env.changed` (up, down) and `env.exec.started` / `env.exec.finished`.
  Repositories: every one at `/repos/<name>` and one at `/workspace` (the
  `primary` of `repos`, else its first; without `repos`, `repo` or the most
  recent checkout). `repos` entries the session hasn't checked out are
  checked out (`checkoutRepo`, as `git.checkout`); `{ project, ref }` makes a
  detached worktree at `<worktreesRoot>/<sessionId>/refs@/<key>/<ref>`
  (`refWorktree`, fresh on each start, `session.meta.refWorktrees`) mounted
  read-only. Each repository's mirror (`git.mirrorPath(url)`, where its
  worktrees' `.git` files point) is mounted read-only at the same path, and
  `GIT_CONFIG_*` sets `safe.directory=*`: read-only git works inside, commits
  fail there. A running environment asked for repositories it lacks returns
  `missing` and the exact `env.up { …, restart: true }` call.
  `env.exec` with no running environment starts the default one (the checkout,
  or with none the default profile and no repository), and runs a string `cmd`
  with `sh -c`, unless the string is a JSON list of strings, which is run as that
  argv (`argvOf`). It keeps the head and tail of long output (`headAndTail`, 3000
  characters each for stdout) and then says to redirect it to a file (`cutNote`).
  File paths are resolved inside the worktree (no `..`, no `.git`, no symlink
  escapes with `nodeWorktreeFs`).
- **Scheduled tasks** (`src/schedules.ts`, `scheduleService(deps)`): the tools and the server's API share it. It
  resolves `at | in | every | cron` (`@mp/events` when.ts), creates a task with its session, a follow-up for a
  session, runs a task now (an event with a `now:<key>` dedupe key), cancels one (its session done, its
  subscriptions ended) and works out "here" for a report. Records are `deps.scheduledTasks` or, without it,
  `createScheduledTasks` over the same records. The answer-where-asked policy posts a task run's final answer to its
  chat report target (a thread, or a new thread in a channel) unless the run posted in chat or ended with `NO_REPLY`.
- **Policies.** The docs policy looks at the run's own entries (after
  `run.data.base`): a successful `git.commit` with a sha and no docs write
  (`docs.write`, `docs.write_chapter`, `git.write_file` on `docs/…` or
  `*.md`) blocks unless the last assistant text says "no docs update needed"
  followed by a colon and a reason, other punctuation or the end of the text. The allow/deny list check stays in the runner (no duplicate);
  `beforeToolCall` only adds the protected-branch gate.

## Tests

`npx vitest run --project node packages/stdlib`: unit tests call every tool
through `registry.execute` on the in-memory stack (`test/helpers.ts`, with the
fake git cache and container runtime), policy tests drive the hooks directly,
and `test/e2e.test.ts` runs sessions with the real runner and router and a
scripted model (fork + wait, chat replies through subscriptions, procedures
with the checklist gate, git with a denied push and the docs policy, commit on
stop, memory, files, session messages). `test/code-mode.test.ts` runs code mode end to end
(the real runner, a scripted model, the fake sandbox, a fake MCP hub): thousands of rows joined with a second tool and
written to `/tmp/out.csv` while the model sees only the summary, the entries beside the history and the events, the
bindings offered, writes refused without `allowWrites`, tools code may never call, hooks and lists, secrets injected and
redacted, the token ending with the cell, the caps per cell and per run, a crash in the middle of a cell, an
unavailable tool, and policy notes kept out of what code gets. `test/env-egress.test.ts` covers env
naming, egress allowlists and narrowing, and the SSH key passed to git;
`test/env-direct.test.ts` direct networks (not narrowed by the project, the
model can't ask for or widen to one, turned off by the deployment, running
environments keep what they started with).
`test/local-projects.test.ts` covers `projects.create_local` (membership, once per call, the toolsets), checkout and
push of a local repository without the SSH key and the branch subscription, protected branches refused, and that no
tool merges. `test/project-files.test.ts` covers `projects.read_file` / `list_files` (a branch while main is empty,
the empty-main hint, ranges, binary and big files, git host projects) and the `git.checkout` ref note.
`test/import-files.test.ts` covers `projects.import_files`: own branch only (protected and others refused), what is
left out and why, caps, path escapes and shared files, an empty local repository started by a fast-forward, once per call.
`test/env-repos.test.ts` covers `env.up { repos }`: missing checkouts made, read-only ref worktrees, the `/workspace`
choice, several checkouts without `repos`, the read-only mirror mounts, a running environment and `restart`.
`packages/server/test/env-git-docker.test.ts` (opt-in, `MP_DOCKER_TEST=1`) runs git log/show/status inside a real
container and checks that commit fails there.
`test/schedule.test.ts` covers `schedule.*` and `sessions.follow_up`: one-offs, recurring in words and cron, the
company time zone, the task's session and requester, a retried call, bad input, "here" and other report targets,
list/update/pause/run now/cancel on the employee's own tasks only, and the router's toolset.
`test/tools-on-demand.test.ts` covers the core set and groups (every default tool classified, every on-demand tool
named in the prompt), `offeredTools`, `tools.find` and `tools.load` (ranking, patterns, the toolset as the boundary,
the meta and its protection, forks and loops inheriting), and the switch (prompt section, no loaders when off).
`test/session-outcomes.test.ts` covers `sessions.get` runs (requesters with handles, the request from the event or
the instruction, paging, later requests), outcomes in `list` and `tree` (the document line, produced items, waits
for a suspended run, a local branch ahead, an MR; none for a merged branch; a paused run's reason), `fs.share`
recording what it shared, `sessions.finish { result }` and `sessions.wait` returning it, and `sessions.contents`
(a collapse with its entries read back, an offload, a compaction, restore refusing to reopen a collapsed entry).
`test/projects-entry.test.ts` covers the "Your projects" text (none, one line per
project, `you`, role order, the limit), skipping a repeat, new sessions and forks
getting the current list with the system prompt byte-identical after an
assignment, and `directory.projects_of` defaulting to the caller.

## Replacing it

Write another package at L5 that registers tools on a `ToolRegistry` and
policies on `Hooks`, and switch the composition root to it. Tool names are
what sessions store in their toolsets, so keep them (or migrate toolsets).
