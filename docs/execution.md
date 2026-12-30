# Execution model

**Status: draft for review.** Nothing here is implemented yet. It proposes how
the features in the [spec](spec.md) actually run: how events come in, how work
is scheduled, how sessions and their history are stored, and what happens when
something crashes. The [decisions to review](#decisions-to-review) are listed
first. The rest of the document explains them.

## Decisions to review

| #  | Decision | Section |
|----|----------|---------|
| 1  | Postgres is the database and the source of truth. **BullMQ** (on Redis) is the job queue and the timer. Queue state can always be rebuilt from Postgres. | [Storage](#storage-and-processes) |
| 2  | Session history is an append-only **tree of entries**, like git commits. A session is a pointer to one entry (its head). | [History](#history-as-an-entry-tree) |
| 3  | Fork, rewind, offload and commit are pointer operations on that tree, and none of them copy or delete history. | [History](#history-operations) |
| 4  | A **run** is the unit of scheduling. Each runnable run is a BullMQ job. Workers are stateless, and BullMQ's job locks and stalled-job detection hand crashed runs to another worker. | [Runs](#runs) |
| 5  | Every step is journaled before and after it happens, so a crashed run resumes from its last step, not from the start. | [Steps](#steps-and-journaling) |
| 6  | Waiting (for children, people, containers or time) **suspends** the run and frees the worker. A completion event wakes it up again. | [Suspending](#suspending-and-waking) |
| 7  | Side effects go through an **outbox** with idempotency keys. After a crash, an effect whose outcome is unknown is never blindly retried. | [Side effects](#side-effects) |
| 8  | Routing is **deterministic code**, not a model call. The model only gets involved in the router session, for input that nothing else claims. | [Routing](#routing) |
| 9  | One continuing run per session at a time. Ephemeral runs of the same session can run in parallel. New events wait in the session's inbox and are injected at the next step. | [Concurrency](#concurrency-per-session) |
| 10 | Commit is compare-and-swap on the session head. If the head moved in the meantime, the run commits a summary on top of the new head. | [Commit](#commit) |
| 11 | The context sent to the model is assembled in a fixed order, and only grows at the end, so prefixes stay cacheable. | [Context assembly](#context-assembly) |
| 12 | Limits are checked before every model call and at every fork or loop. Pause and kill are flags checked at step boundaries. | [Limits](#limits-pause-and-kill) |
| 13 | Everything runs in Docker in deployment: one app container (API, web UI and the agent loop) with the Docker socket, plus Postgres and Redis. Development needs no Docker. | [Deployment](#deployment) |

## Overview

```
  sources                ingest           route             queue            execute
 ─────────              ────────         ───────           ───────          ─────────
 MCP notifications ─┐
 MCP pollers ───────┤                  subscriptions
 webhooks ──────────┼──► events ──────► tags         ──►   runs    ──────►  workers ──► model (OpenAI API)
 harness chat ──────┤    (deduped)     triggers            (queued)          │     ──► tools (stdlib, MCP)
 schedules/timers ──┤                  router session                        │     ──► containers, git
 web UI ────────────┘                                                        │
                                                                             ▼
                                  new events (completions, replies, results) ◄── journal, outbox, usage
```

Everything in the diagram is a table, a queue, or a process that reads and
writes them. Nothing lives only in a process's memory.

## Storage and processes

**Postgres** holds all state ([database first](spec.md#database-first)).
Extension fields on contacts, projects and the rest are `jsonb`, validated
against the schema the deployment declared. `LISTEN/NOTIFY` pushes changes to
the web UI for live updates.

**BullMQ**, on Redis, is the job queue. It was chosen because it's easy to
test and gives us retries, delays, priorities and rate limits out of the box.

- **Queues:** `events` (to route), `runs` (to execute), `effects` (outbox
  deliveries), `pollers` (MCP pollers, as repeatable jobs).
- **Timers:** schedules, timeouts, retry backoff and `wait` timeouts are
  delayed or repeatable BullMQ jobs, so there's no separate scheduler.
- **Postgres stays the source of truth.** A job only carries ids, e.g. "run
  `r42`". The worker loads the actual state from Postgres. Rows are written
  before their job is enqueued, so a job never refers to something that
  doesn't exist yet.
- **Rebuildable.** If Redis loses its data, the queues are rebuilt from
  Postgres: every run in `queued`, every event not yet routed, and every effect
  not yet delivered is enqueued again. Duplicate jobs are harmless, because
  job ids are the row ids and state changes in Postgres are guarded (a run
  can only move from `queued` to `running` once).

The harness has a few process roles:

| Role      | Does                                                               |
|-----------|--------------------------------------------------------------------|
| ingest    | receives webhooks, MCP notifications, runs MCP pollers, writes `events` |
| router    | turns events into runs, deterministically                          |
| worker    | executes runs: model calls, tool calls, containers                 |
| web       | the [web UI](spec.md#web-ui) and its API, live updates via `NOTIFY` |

**For now the loop stays local:** all roles run in one Node process, together
with the API and the web UI. That host also has the
[git cache](spec.md#git-repositories) and Docker. BullMQ workers are what
would move to other processes or hosts later. That doesn't change the model,
but runs that need a checkout will need to stick to the host that holds it.

## Events

Every input is first written as a row in `events`, before anything acts on it:

| Field        | Notes                                                        |
|--------------|--------------------------------------------------------------|
| `id`         |                                                              |
| `source`     | e.g. `mcp:linear`, `mcp:slack`, `chat`, `timer`, `ui`, `git`, `run` |
| `type`       | e.g. `task.assigned`, `message.posted`, `run.completed`      |
| `dedupe_key` | unique; source + external id, so the same notification delivered twice is stored once |
| `subject`    | the thing it's about: a task, thread, PR, session…           |
| `actor`      | the contact who caused it, resolved through `handles`, if known |
| `payload`    | the raw content, kept as untrusted data                      |
| `received`   |                                                              |

- **MCP inbound** (an open question in the spec). The proposal is to support
  all three ways, each normalised into `events` by an adapter: MCP
  notifications where the server sends them, pollers where it doesn't
  (a poller calls a list tool periodically and diffs the result against what
  it saw last time), and webhooks received by the ingest role.
- **The harness's own events.** Run completed, run failed, child finished,
  container job done, timer fired, limit reached. These are events too, so
  waking a parent is the same mechanism as receiving a Slack message.

## Routing

The router takes each new event and decides, **in code**, which session or
sessions get it. The first rule that matches wins, except that subscriptions
and tags combine as described below:

1. **Session tag.** `@employee#slug` delivers to that session.
2. **Subscriptions.** Every session subscribed to the event's `subject`
   receives it, if the subscription's event-type globs and its optional
   **filter** match. A filter is a MongoDB-style JSON query evaluated with
   [sift](https://github.com/crcn/sift.js), e.g.
   `{ "payload.author.kind": "contact" }`. Triggers take the same kind of
   filter, so both stay plain data. If the event carries tags, only
   tagged sessions are marked *expected to act*. Without tags, the subscriber
   marked **primary** at subscribe time is expected to act. The others get it
   as context. When no primary subscriber got it (its session is gone), the
   oldest remaining one acts, unless the message is addressed to someone
   else. A subject a session follows has an owner: follow-ups, triggers,
   watched channels and the fallback never also run a router on it (tags
   still do). Live, those router runs forwarded the same message to the
   subscribed session a second time.
   **Resolvers** registered by higher layers add recipients. For example, the
   sessions that are members of a chat channel get its messages, but aren't
   expected to act, and a [scheduled task](spec.md#scheduled-tasks)'s firing
   goes to the task's session (trusted, expected to act).
3. **Employee tag.** `@employee` delivers to that employee's router session,
   unless one of that employee's sessions already acts on the event.
   **Follow-ups** count as a tag: a person's untagged reply in a chat thread
   goes to the employees whose sessions already posted in it (their router
   session, unless one of their sessions already acts), so nobody has to tag
   an employee again to continue a conversation. Replies from AIs don't, so
   this can't loop.
4. **Triggers.** The first matching trigger, by source, type and filters,
   delivers to its assigned context.
   **Watched channels.** A new message or thread reply that still nobody acts
   on, in a channel an employee [watches](spec.md#watched-channels), goes to
   that employee's router session as information (`watch`: not expected to
   act, untrusted, an ephemeral run). The router decides whether to get
   involved. The run waits a few seconds, and later messages in the same
   conversation join it while it hasn't started (it's cancelled and replaced
   by one with all of them), so a burst is one router call. Not for a session's own message, one that tags an employee, one
   from an AI employee, one addressed to other people, or a bare
   acknowledgement (emoji, "thanks", "ok", "+1").
5. **Fallback.** Anything left over goes to the router session of the employee
   whose scope covers the subject, or to the deployment's default router
   session.
   Not for plain chat between people (in chat, or a Slack channel message that
   doesn't mention the employee, or an edit of one, `payload.plainConversation`), not for a message addressed to someone
   else (it opens by mentioning others, not this employee, `payload.addressedToOthers`:
   two employees' Slack apps both get it, and only the one mentioned acts; a
   mention later in the sentence, as in "do the same for @Ana", is what it's
   about, so a thread's owner still answers it),
   and not for reactions (the thread's owner gets them through its
   subscription). Nor for GitLab or GitHub events that aren't about the employee:
   pushes, pipelines and jobs never (the session that pushed follows its
   branch and merge request by subscription), merge requests and issues only
   when assigned to it or asking its review, comments only when they mention
   its GitLab username or GitHub login or are on a merge request, pull request or issue it
   commented on (a person's follow-up needn't tag it again, also after the merge,
   when its subscriptions are gone), and never its own actions. Live, nearly every
   unclaimed GitLab event ended in "nothing to route", each a full router
   call. Nor for Linear events that aren't about it: only an issue assigned
   to it, a new comment that mentions it, or a new comment on an issue
   assigned to it or that it commented on (from the Linear events seen so
   far), and never its own actions; status moves, edits, labels and comment
   edits don't (live, each one cost a router run that said "just a status
   change", ten at once for a bulk edit). Nor a comment mirrored from a Slack
   thread (`syncedWith` slack: an issue made from a thread syncs its replies
   both ways) when the employee has Slack, which brought it the message
   itself (live, every reply reached the work session twice, its own too).
   A session following an issue still
   gets all of them by subscription. A trigger still routes any of them: triggers come first. A router's final text is its decision, never posted as a
   reply: the session it starts answers.

After an event is routed (bus `event.routed`), an event that closes its
subject ends every subscription to it: a GitLab MR or GitHub pull request merged or closed, a Linear
issue completed, canceled or removed, a local project's branch merged or
deleted (`local-git` `branch.merged` / `branch.deleted`). The closing event
itself is delivered first, so the session still learns what happened.

Only the router sessions in steps 3, 4 (watched channels) and 5 involve a model. That's where
[untrusted input](spec.md#untrusted-input) is judged critically, and where
work nobody has claimed gets assigned.

A session never receives its own messages back. Each delivery also carries
whether the input is **trusted**: it is when it came through a subscription,
a direct tag or membership, and it isn't when it came through a trigger or
the fallback. Untrusted input is marked when it's rendered for the model.

The router's output is a **delivery** per receiving session, which either
becomes a new run or goes into the inbox of a run that's already going (see
[concurrency](#concurrency-per-session)).

## History as an entry tree

A session's history is stored as **entries**. An entry is one item in the
history (a message, a tool call, a tool result, an event, a summary, or a
pointer), and it points to its parent entry:

| Field       | Notes                                                           |
|-------------|-----------------------------------------------------------------|
| `id`        |                                                                 |
| `parent`    | previous entry, or none for a root                              |
| `kind`      | `system`, `user`, `assistant`, `tool_call`, `tool_result`, `event`, `summary`, `pointer` |
| `content`   | a hash into a content-addressed `blobs` table                   |
| `run`       | the run that created it                                         |
| `usage`     | tokens, for entries produced by a model call                    |

- Entries are **never modified or deleted**. That's how "no context is lost"
  is guaranteed. The one exception: a key someone pasted, which must never have
  been stored, is replaced by a placeholder in place (`npm run secrets:scrub`,
  [spec](spec.md#keys-pasted-into-messages)); the entry keeps its id, parent and
  meta.
- Some entries hang **beside** the path (`meta.aside`): tool calls a
  `code.run` cell made from its code (code mode, `meta.nestedIn`), chained
  under the entry the run was at when the cell started. They are in the tree
  for the log and the UI, but no history includes them, so the model never
  sees them; the cell's result points at the chain (`meta.nestedTip`).
- Content is stored once by hash, so a 200 KB tool output that appears in 50
  forks is stored once.
- A **session** has a `head`: the entry its history currently ends at. Its
  history is the path from the root to `head`.
- A **"point" in history** (an open question in the spec) is simply any entry.

### History operations

All of them create entries or move pointers. None of them rewrite or delete
anything.

| Operation | What happens in the tree |
|-----------|--------------------------|
| fork      | a new session whose `head` is the chosen entry. Nothing is copied. |
| loop      | *n* forks from the same entry, each with one `user` entry for its item on top |
| commit    | the session's `head` moves to the run's last entry ([compare-and-swap](#commit)) |
| ephemeral | the run's entries stay in the tree for the log and the UI, but `head` never moves to them |
| rewind    | a new `summary` entry whose parent is the earlier entry, and the run's `tip` moves to it (a jump back). Collapsing a stretch (`keepFrom`/`keepAfter`) also re-creates the entries after the stretch verbatim on top of the summary, like offload; kept results whose call was collapsed bring a copy of their assistant entry with only those calls. The point may be anywhere on the run's path, earlier runs included. The detailed branch stays in the tree. |
| offload   | a new `pointer` entry replaces the message. The entries after it are re-created on top with the same content hashes, so it's cheap, but the cached prefix is invalid from that point on. |
| restore   | the same thing in reverse: the original entry goes back into the path |
| compact   | the same as rewind to the root, with a summary of everything. It's done only when required and recorded like any other operation. It may keep the latest entries: they are re-created verbatim on top of the summary. |

The web UI can show all of this as a tree. Every summary and pointer links to
the branch or entry it stands for. The model gets the same map as a table of
contents (`sessions.contents`): each summary and pointer on its current path
with the entries it replaced (from the summary's `rewoundTo`, `replacesTip`,
`collapsedFrom`/`collapsedTo` and `keptFrom`), their size and how to read them
back.

## Runs

A **run** is the unit of scheduling: one piece of work in one session.

| Field     | Notes                                                              |
|-----------|--------------------------------------------------------------------|
| `id`      |                                                                    |
| `session` |                                                                    |
| `mode`    | `continuing` (committed by default) or `ephemeral`                 |
| `base`    | the session's `head` when the run started                          |
| `tip`     | the run's latest entry                                             |
| `state`   | see below                                                          |
| `cause`   | the event or delivery that started it, with the event's `source` (`slack`, `chat`, …) when an event did |
| `requesterId` | the person whose request started it                            |
| `requests` | later requests taken from the inbox while it ran (event, sender, when); the latest sender is who it works for from then on |
| `result`  | how it ended: status, output, error, and the structured `result` of `finish { output, result }` |
| `worker`  | which worker holds it, while running                               |
| `wait`    | what it's waiting for, while suspended                             |

The default mode comes from how the run started: a subscription or a direct
tag gives `continuing`, and a trigger or loop item gives `ephemeral`. A
template or trigger can override it. This is the proposed answer to "can a
trigger or template set the default".

```
            ┌───────────── resume ──────────────┐
            ▼                                   │
 queued ──► running ──► suspended ──(event)──► queued
   ▲          │   │
   │          │   └──► completed | failed | cancelled
   │          ▼
   └─resume─ paused   (limit reached, supervisor, person, kill switch)
```

- **Claiming.** A run in `queued` has a job in the `runs` queue. A worker picks
  up the job, and moves the run to `running` in Postgres, but only if it's
  still `queued`.
- **Crash.** BullMQ holds a lock on the job while the worker renews it. If the
  worker dies, BullMQ detects the stalled job and gives it to another worker,
  which resumes the run from its journal.
- **Priority.** Runs caused by a person, such as a chat reply or a UI action,
  get a higher job priority than background runs. There's a concurrency cap
  per employee (BullMQ groups or rate limits), so one busy employee can't
  starve the others.

## Steps and journaling

A run is a loop of **steps**. A step is one model call, or one tool call. Each
step is journaled:

1. **Before:** write the step's intent: the request, or the tool name and
   arguments.
2. **Do it.**
3. **After:** write the result as an entry and move the run's `tip`.

On resume, the worker reads the journal:

- A step with a result is done, so it moves on.
- A **model call** with no result is simply made again. The only cost is
  tokens.
- A **tool call** with no result goes through the
  [side effects](#side-effects) rules.

## Suspending and waking

Anything that takes a while **suspends** the run instead of holding a worker:

| Waiting for                     | Wakes on event          |
|---------------------------------|-------------------------|
| `wait` on children (one, some, all) | `run.completed` / `run.failed` of the children |
| a person's reply or approval    | `message.posted` in the thread, or an approval event |
| a container job (build, tests)  | `job.finished`          |
| a timeout or a delay            | `timer.fired`           |

- A suspended run holds no memory and no worker. Thousands of them cost nothing
  but rows in a table.
- The wake condition is stored on the run (e.g. `all of [r1, r2, r3]`, with an
  optional timeout). When the condition is met, the run goes back to `queued`.
  When it resumes, it gets the results as a `tool_result` entry for its
  `wait` call: each child's output, error and structured `result` (as is).
- **A call is always answered before anything else is said.** A run killed
  after it suspended but before its call's result was written answers that
  call first when it wakes, and only then gets its `[wait finished]` note.
  Rendering a request also moves a result that ended up after a note back
  next to its call, since the provider refuses anything between them: live,
  a run killed in a deploy woke with the note first and failed, and so did
  every later run of its session.
- Long tools such as container jobs are asynchronous: the tool returns a
  handle straight away, and the model can `wait` on it or keep working.
- **Timeouts and cancelling children** (an open question in the spec): `wait`
  takes an optional timeout, and a parent can cancel any of its children.
- **One worker per run.** Only one `queued -> running` transition wins. A job
  that finds its run `running` takes it for the retry of a job whose process
  died, and resumes from the journal, so nothing else may look like that: the
  timer of a wait only wakes a run that is still waiting (its job says it is a
  timer), and a process never works on a run twice at once. Live, a wait ended
  early, and when its time ran out while the woken run was working, a second
  worker went on with the same run.
  Cancelling is a flag the child sees at its next step.

## Side effects

Every tool is registered with an **effect class**:

| Class          | Examples                                  | After a crash                      |
|----------------|-------------------------------------------|------------------------------------|
| read           | read a doc, search, list tasks            | retry                              |
| idempotent     | post in harness chat, set metadata, update a ticket field | retry with the same idempotency key |
| non-idempotent | post in Slack, create a ticket, send email | **don't retry**: mark it *uncertain* |

- Writes go through an **outbox**: the intent is stored with an idempotency key
  (run id plus step number) before the call is made, and the outcome after.
- For **uncertain** effects, the run resumes with a note in its history
  ("this call may or may not have happened"). The model then checks, e.g. by
  reading the thread or searching for the ticket, before deciding to retry.
  This is what a person would do after a network error.
  When the run was tried again because a dependency it needed was
  unavailable (an MCP server that couldn't be reached), the note says the
  call was cut off and why (`retriedFor` on the run, cleared once told),
  not that the harness restarted.
- The harness's own systems (chat, database, git branches, containers) are
  designed to be idempotent, so uncertainty only comes from outside systems.
- **Calls from code** (code mode) are tool calls of their own, each with the
  key `<run>:<step>:<call>.<n>`. The `code.run` that made them is
  non-idempotent: after a crash in the middle of a cell it is marked
  uncertain, with the calls its code had already made listed, never re-run.
- **Timeouts.** Every tool call has a time limit (`TOOL_TIMEOUT_S`, 120 s,
  unless the tool declares its own; see the spec's tool registry). At the
  limit the call's signal is aborted and the call ends with a "timed out"
  error without waiting for the handler. A non-idempotent call that timed out
  is uncertain, like one cut off by a crash: the result says it may or may not
  have happened, and the model checks before retrying.
- Transient failures are retried with backoff. After the retry limit, the step
  fails, the model sees the error, and it decides what to do.

## Concurrency per session

The spec asks what happens when events arrive faster than a context can handle
them. The proposal:

- **One `continuing` run per session at a time.** It is the only kind of run
  that normally moves `head`, and running them one at a time keeps a
  continuing conversation coherent.
- **The inbox.** A delivery for a session that already has a `continuing` run
  goes into the session's inbox. At the next step boundary, the worker appends
  all pending inbox items as `event` entries, so the model sees them mid-task,
  like a person noticing a new message. If no run is going, the delivery
  starts one. Each inbox item carries its sender; an item that asks the run to
  act is added to the run's `requests`, and the tool calls after it carry that
  sender as the requester (so a commit made for a follow-up names whoever asked
  for it, not whoever started the run). A run started for an item left in the
  inbox is for that item's sender.
- **Ephemeral runs in parallel.** Ephemeral runs don't move `head`, so several
  can run at once from the same `head`, up to a per-session limit, e.g. an
  intake context handling ten new tasks at once. Beyond the limit, they queue.
- **Ordering.** Deliveries to one session are processed in the order they were
  received.

## Commit

Commit moves the session's `head` from the run's `base` to its `tip`, as a
**compare-and-swap**:

- A **failed** run commits too (a continuing one, or one asked to commit),
  whether the employee ended it as failed or it crashed: its request, its work
  and why it failed are part of the session. Only a cancelled run is left out.

- If `head` is still `base`, it simply moves. This is the normal case.
- If `head` moved in the meantime (another run committed first), the run's
  history no longer follows on from the current head. The run then commits a
  **summary** instead: it produces a `summary` entry (one extra model call) and
  appends it on top of the new head. Its full branch stays in the tree.
- Committing a run as a summary on purpose uses the same path.
- The tip doesn't have to descend from `base`: a rewind or compaction may
  reach into entries of earlier runs, so the run's path no longer contains
  `base`. The compare is still on `head` = `base`: if nobody moved the head,
  it moves onto the rewritten branch (the next run sees the collapsed
  history); if somebody did, the summary fallback above applies and the
  rewrite stays a property of the run.

## Context assembly

The request sent to the model is built in a fixed order, so that the prefix
stays the same across calls, runs and forks:

1. **Employee prompt**: identity, personality and interaction rules. This is
   the same for every session of that employee.
2. **Tool definitions**, in a fixed order. The tool set is fixed when the
   session is created, because changing it in the middle breaks the cache;
   it is brought up to date only as a run starts, with a note in the history
   (see the spec's whitelist section). The employee prompt is likewise the
   current one, swapped in for the stored first entry.
   With tools on demand (`TOOLS_ON_DEMAND`, on by default) the definitions
   sent are the session's core tools plus the ones it loaded
   ([tools on demand](spec.md#tools-on-demand)). Loading one changes the
   tool list from the next call on: a one-time cache miss in that session,
   in exchange for every call of every other session not carrying the
   definitions of tools it never uses. The list is append-only within a run
   and carried from run to run (`toolOrder` on the run): a loaded tool goes at
   the end, the others keep their place.
   Cache breakpoints: the end of the history the run started from, the end
   of the previous step's prompt and the newest message (three at most), so
   each step reads the whole previous prompt from the cache.
3. **Session history**, from the root to `base`. It's shared with every fork
   and every earlier run.
4. **Run entries**, from `base` to `tip`.
5. **New inbox events**, appended at the end.

- Anything that changes per call, like the current time, a budget warning or an
  uncertain-effect note, goes at the end, never earlier.
- Relevant memories and linked docs are loaded **once**, as entries when the
  session or run starts, not re-injected in every call.
- Entries are rendered to OpenAI messages the same way every time, byte for
  byte. A tool result's message starts with `[call <id>] `, the id of its
  call, so the model can name it to `sessions.rewind`, `offload` and
  `restore` (providers don't reliably show models their tool call ids).

### Context size and compaction

The runner keeps each request inside the model's **context window**:

- **The window** comes from `MODEL_CONTEXT_TOKENS` for the deployment's model,
  else from a table of known models (`contextWindowOf` in `@mp/model`), else
  128k.
- **Measuring.** Each model call reports its prompt tokens. The runner stores
  them on the run (`run.data.context`: tokens, window, characters of the
  request), and estimates the next request from its characters with the ratio
  that call measured. The estimate covers everything appended since (tool
  results, inbox events) and any change to the history (a rewind, offload or
  compaction).
- **Notes.** Before a model call whose estimate crosses 50% or 75% of the
  window, a `system` entry (`meta.contextNote`, `meta.transient`) tells the
  model its size and what to free, with ready calls:
  - The biggest finished **stretches**: consecutive tool-call turns (notes
    between them don't break one; a message, a reply or a summary does), at
    least two calls, as `call_a … call_k (projects.read_file ×12) ≈ 30k
    tokens` and `sessions.rewind { from: "call_a", to: "call_k", summary }`.
  - The biggest single **result**: `call_x (env.exec) ≈ 9k` and
    `sessions.offload { entryId: "call_x", text }`. A result inside a
    suggested stretch is listed only when it is at least a third of it.
  - At most three, each at least 2% of the window, tokens estimated from
    characters at the run's measured ratio. Never the latest turn with tool
    calls (the model hasn't seen its results yet), never a turn with a call
    that has no result.
- **The near-limit instruction.** At 80% (`CONTEXT_NEAR_AT`; only when below
  `CONTEXT_COMPACT_AT`; 0 turns it off) the entry is a `user` message
  (`meta.contextNear`) instead: "Context nearly full (≈Nk of Mk). Before
  continuing, free space: …", with the same suggestions, asking to keep
  verbatim what the rest of the work needs and to update the session
  document. If the model's next calls don't free space and the estimate
  reaches the compaction threshold, automatic compaction runs as below.
- **Once per threshold.** The run keeps the highest threshold noted
  (`run.data.context.noted`). A threshold is armed again only when the
  estimate falls 15 points below it (a compaction or a big collapse), so a
  small dip and rise (an offload) says nothing new. Summaries written by a
  rewind or compaction record the level noted (`meta.contextNoted`); a new run
  starts from the latest summary's level and the notes after it, so a
  continuing session isn't told twice, and an ephemeral run (whose notes went
  with it) is. At most one note per model call, and only when no tool call is
  open, like the toolset note when a run starts.
- **Notes aren't kept.** A rewind or compaction doesn't re-create context
  notes (`meta.contextNote` or `meta.transient`) in the part it keeps: they
  describe the context as it was.
- **Automatic compaction.** Before a model call whose estimate is at 85% of
  the window (`CONTEXT_COMPACT_AT`; 0 turns it off), or after the provider
  refused a request as too long:
  1. The cut: the latest entries worth about 15% of the window (or of the
     request, if that is smaller) are kept. A cut never separates a tool call
     from its results: results whose call would be summarised are summarised
     with it.
  2. A model call without tools, on the history up to the cut plus an
     instruction, writes the summary (`max_tokens` 8000). The instruction asks
     for the goal and deliverable, decisions, the current state, what is
     still to do, and verbatim everything the rest of the work needs (exact
     line numbers, file paths, quotes, figures, ids, links). Its usage is recorded
     like any model call. Providers that insist on tool definitions get a
     second try with them.
  3. `compact` with `keepFrom`: a `summary` entry on the first entry
     (`meta.automatic`, `tokensBefore`, `window`, `keptEntries`,
     `contextNoted`) and the kept entries re-created on top.
     `context.compacted` goes on the bus. A continuing run (or an ephemeral
     one that commits) also appends a line to the session document under
     `## Compactions`: when, the size, and the summary (whole up to 600
     characters, else its first 400); the section keeps the latest five
     lines. A failure to write it is logged and ignored.
  4. If any of this fails, `context.compact_failed` goes on the bus, it's
     logged, and the run carries on. It pauses instead, with a `pauseReason`
     starting "context full", when the request clearly can't fit: the estimate
     is over the window, or the provider refused it again. Resuming tries to
     compact again.

  Compaction only moves the run's tip. In a **continuing** run the commit then
  moves the session's head onto the compacted branch (or, if the head moved,
  commits a summary as usual). In an **ephemeral** run the session's head
  never moves, so the next run starts from the uncompacted history and may
  compact again: the summary is a property of that run, not of the session.
  The same holds for `sessions.compact` and `sessions.rewind` called by the
  model (unless the ephemeral run commits).
- **Collapsing with `sessions.rewind`.** The tool resolves `from` to the
  turn that made the call (its assistant entry) and `to` to the end of its
  turn's results, or, when `to` is in the current turn, to its own result. It
  checks the points (on the path, `to` finished, not the rewind call itself,
  `to` not before `from`, not the first entry) and returns the stretch, the
  entries kept, the context before (`run.data.context`) and after (estimated
  by characters, at the run's measured tokens per character) and a reminder
  for the summary. The runner applies the `rewind` control signal (`toEntry`,
  `summary`, `keepAfter`) after the turn's results are appended, so rewind's
  own result is among the kept entries. A history change that no longer
  applies when the runner gets to it (another call of the same turn changed
  the history) leaves the history as it is and appends a `system` note saying
  so (`meta.historyOpFailed`); the run goes on.
- **Oversized tool results.** A result whose text is longer than 20,000
  characters (`TOOL_RESULT_MAX_CHARS`) is appended in full and offloaded at
  once: a `pointer` entry (`meta.automatic`) with its head and tail and how to
  read the rest takes its place. The full result stays in its entry;
  `sessions.restore` reads it in pieces (`offset`, `length`) or puts it back.
  A pointer standing for a tool result records the call's id and is rendered
  as that call's tool message, so the history stays a valid tool exchange and
  the result still counts as checklist evidence. Results with images are left
  alone.

## Limits, pause and kill

- **Budget ledger.** Every model call writes its `usage`. Before each model
  call, the worker checks the budgets that apply (run, session, tree, then
  the day or month of the requester, the employee and the deployment) against
  the ledger. Deployment defaults apply without configuration; limit records
  override them per target, the most specific winning.
- **Step and wall-clock limits.** Before each model call the worker also
  checks the run's steps and the time it has worked (`activeMs` plus the time
  since it last started running; waits, pauses and queue time don't count).
  Over either, it pauses between steps, never in the middle of a tool call.
  Resuming gives a fresh allowance.
- **Runs at once.** A queued run whose employee already has its cap of runs
  `running` isn't started: its job is re-queued with a short delay.
- **Fork and loop checks.** Depth, fan-out and the number of sessions running
  at once are checked when a fork or loop is created. A loop that would go over
  the limit isn't started at all.
- **AI-to-AI streak.** The router counts messages between employees in a thread
  since a person last took part. Past the limit, deliveries in that thread
  pause.
- **Reaching a limit** puts the run in `paused` and posts to the requester or
  owner. They can resume it (optionally with a higher limit) or cancel it.
- **Pause and kill** are flags at the run, session, tree, employee and global
  level. Workers check them at every step boundary. Kill also aborts a model
  call or container job that's in progress. The global flag is the kill switch
  the spec asks about.
- **Supervisor hooks.** Lifecycle events (a run finishing, a tree growing past
  *n* sessions, budgets at 80 % (also posted in `#alerts`), AI-to-AI streaks, uncertain effects,
  suspicious input) are published as events that the
  [supervisor](spec.md#supervisor)'s triggers subscribe to. The supervisor
  pauses things by setting the same flags. It has its own budget.

## Checkouts and environments

- A git **checkout** (worktree) belongs to a **session**, not to a run. It's
  created when the session first needs it and removed when the session ends.
  Its forks get their own worktree from the same commit.
- A container **environment** also belongs to a session. It's torn down when
  the session ends, or when it has been idle for a set time.
- Both are recorded in the database, so a crashed worker's checkouts and
  containers can be found and cleaned up, or reattached when the run resumes.

## What this proposes for open questions in the spec

| Spec question | Proposed answer |
|---------------|-----------------|
| How are MCP inbound events delivered? | All three: notifications, pollers, webhooks, normalised into `events`. |
| What is a "point" in history? | Any entry. |
| Can two sessions in a tree be merged? | Not as a tree operation. One session reads the other's result or summary and commits that. |
| Does `wait` take a timeout, can children be cancelled? | Yes and yes. |
| Can a trigger or template set the run mode default? | Yes. It defaults from how the run started. |
| Events faster than a context can handle? | Inbox for continuing runs, parallel ephemeral runs up to a limit. |
| Which of several subscribers handles an event? | Tagged ones, else the primary subscriber. The others get it as context. |
| Global kill switch? | Yes, as the global pause/kill flag. |

## Secrets and tools at call time

- The worker resolves a tool call against the [tool registry](spec.md#tool-registry)
  and checks it against the employee's whitelist and blacklist again. A call to a
  tool that isn't allowed fails without running.
- It then injects the tool's [secret variables](spec.md#secrets) that are in
  scope, like env vars, only for the duration of the call. The values never go
  into entries, the journal or the outbox.
- Outputs are redacted for secret values before they're stored as entries.
- A tool called from a `code.run` cell ([code mode](spec.md#code-mode-tools-from-code))
  takes exactly this path, in the worker: the sandbox only sends the tool's
  name and arguments over the kernel's stdin/stdout and gets the redacted
  output back, so no secret ever reaches it.

## Deployment

**Everything runs in Docker containers** when deployed:

| Container | Contains                                                          |
|-----------|-------------------------------------------------------------------|
| app       | the API, the web UI and the agent loop (all roles), in one Node process |
| postgres  | the database                                                      |
| redis     | BullMQ's queues                                                   |

- The **app** container mounts the host's **full Docker socket**, with no
  proxy in between. It uses it to start and stop the
  [project environments](spec.md#docker-orchestration) as sibling containers
  on the host, not nested inside itself.
- This is an accepted risk: full socket access means the app has root-level
  control of the host. That's why the host should be dedicated to the
  harness, and why the model never gets raw Docker access. It only reaches
  Docker through the harness's own environment tools, which set the limits,
  networks and mounts.
- The git cache and harness data live in volumes mounted into the app
  container.
- Project environments get their own networks, separate from the harness's
  network, so a project container can't reach Postgres or Redis.
- It ships as one `compose.yaml`.

**Development doesn't need Docker.** The app runs directly with Node, against
a local Postgres and Redis installed through **asdf** and pinned in
`.tool-versions` (see the [README](../README.md#development)). Docker is only needed to work on the Docker
orchestration itself, and for the deployed setup. Tests for every other part
run without it.

## Not covered here yet

- **Language and framework.** BullMQ means the back end is Node, presumably in
  TypeScript. The web UI is React, Tailwind and shadcn/ui
  ([stylebook](stylebook.md)). Frameworks (API server, ORM or query builder)
  are still to be chosen.
