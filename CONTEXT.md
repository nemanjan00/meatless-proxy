# Context management

An AI employee can own a piece of work for weeks: read a codebase, answer
follow-ups, come back after a pipeline fails. Its model only sees a fixed
window of tokens. This page explains how a session stays inside that window
without forgetting what matters. Concepts come first; the mechanics follow in
[How it works](#how-it-works).

The behaviour is specified in
[docs/spec.md](docs/spec.md#context-management-rewind-not-compaction), and the
entry tree in [docs/execution.md](docs/execution.md#history-as-an-entry-tree).

## The problem with classic compaction

The usual answer is **compaction**: when the context is nearly full, ask the
model to summarise the whole conversation, then replace the conversation with
the summary. It works, but it has four costs:

1. **It happens at the worst moment.** The model is in the middle of
   something, the context is at its fullest, and it has to summarise
   everything at once.
2. **Detail is lost for good.** Whatever isn't copied into the summary (an
   exact line number, an id, a quote someone asked for) is gone, and the work
   that depended on it quietly gets worse.
3. **Everything is treated the same.** A finished file read and the person's
   original request get the same lossy treatment.
4. **The cache is thrown away.** Providers cache the unchanged start of a
   prompt. Rewriting the whole conversation means the next call pays full
   price for everything.

## The concepts

### Nothing is ever deleted

A session's history is an **append-only tree** of entries. Freeing context
never deletes or edits anything. It builds a new, shorter path through the
tree, and the old path stays where it was. "Removed" means "no longer on the
path the model sees". So every operation can be read back or undone, by the
model (`sessions.restore`, `sessions.contents`) or by a person in the web UI.

This changes the trade-off. When dropping something can't lose it, you can
drop things early and often.

### Free small things early, not everything late

Instead of one big rewrite at the end, context is freed in **small, targeted
steps while the work goes on**: this one big result, that finished stretch of
file reads. Each step removes something that is clearly done and leaves the
rest word for word.

### The model chooses what to forget, and gets help

The model knows which parts of its history still matter, and the harness
knows how big they are. So the harness **measures and suggests**, and the
model **decides and summarises**. At set fill levels the harness tells the
model how full its context is and names the biggest finished parts, with a
ready call to free each one. The model writes the summary while the material
is fresh and while it knows what the rest of the task needs.

### Summarise a part, keep the rest verbatim

A summary stands in only for the part it replaces. Everything before it and
everything after it stays exactly as it was: the person's request, later
messages, replies already sent, the current turn. Most of the context keeps
its full detail.

The one exception is a **request boundary**. When a new request arrives, a
finished earlier request (the message that asked for it, the work, the reply)
can be collapsed whole, so the next task starts with only what it needs. The
request being worked on is never summarised: a collapse that covers it, or
a message the person sent while the work went on, keeps it word for word
right after the summary.

### Keep the cached prefix

Everything before the first changed entry is byte-identical, so the provider's
prompt cache stays valid for it. Each request marks three places for the
cache: the end of the history the run started from, the end of the previous
step's prompt, and the newest message, so every step reads the whole previous
prompt. The tool list, which comes first, only grows at its end. Freeing
something near the end of the
history costs little; rewriting from the start costs the most. That's another
reason to prefer small, local moves.

### Escalate only when needed

There are three moves, from the most local to the most drastic. The harness
falls back to the drastic one only when the gentler ones weren't used:

```mermaid
flowchart LR
    A["1 · Offload<br/>one big item → a pointer<br/><i>automatic for huge results,<br/>or the model's choice</i>"] --> B["2 · Collapse<br/>a finished stretch → the model's summary,<br/>everything after it kept<br/><i>the model's choice, suggested at 70 / 80%</i>"] --> C["3 · Compaction<br/>everything but the latest part → a summary<br/><i>the harness's safety net at 85%</i>"]
```

| | Offload | Collapse | Compaction |
|---|---|---|---|
| **Replaces** | one entry | a finished stretch of tool calls, or at a new request a whole finished request | all but the first entry and the latest part (`CONTEXT_COMPACT_KEEP`, 15% of the window) |
| **With** | a pointer and a preview | the model's own summary | a summary written by a separate call |
| **Who decides** | the harness (huge results) or the model | the model, prompted by notes | the harness (or the model, explicitly) |
| **Detail kept** | everything except that entry | everything outside the stretch | the first entry and the recent tail |
| **Cache kept** | up to that entry | up to the stretch | only the first entry |
| **Undo** | `restore` puts it back | each entry readable with `restore` | each entry readable with `restore` |

The cheapest token is one that never enters the context. For data work across
tools (several calls, joins, exports) the model writes one `code.run` whose
code calls the tools itself ([code mode](docs/spec.md#code-mode-tools-from-code)):
the rows go from tool to code to a file, the model sees the cell's short
summary, and the calls are kept beside the history, not on it.

## The three algorithms

### 1 · Offload: swap one big thing for a pointer

**Idea.** One item dominates the context: a 180 KB log, a lockfile, a long
document. Put a **pointer** in its place. The pointer says what it was,
shows a preview, and says how to read the rest. The original stays in the
tree and can be read in pieces or put back.

```mermaid
flowchart LR
    subgraph before [Before]
        direction LR
        a1[assistant<br/>calls c1] --> r1["tool_result c1<br/>(180k chars)"] --> a2[assistant] --> u1[user]
    end
    subgraph after [After]
        direction LR
        b1[assistant<br/>calls c1] --> p1["pointer → c1<br/>head 3,000 + tail 1,500 chars<br/>+ how to read the rest"] --> b2["assistant (copy)"] --> b3["user (copy)"]
        p1 -. original kept .-> r2["tool_result c1<br/>(full, in the tree)"]
    end
    before ~~~ after
```

It happens automatically for results too big to keep at all, and the model
can do it for anything it has read and no longer needs word for word.

**Offload to a doc.** The model can first write what matters into a docs
chapter, so the pointer reads "see doc *X*, chapter *Y*". That turns private
context into shared knowledge: other sessions read the chapter, and any of
them can correct it. The pointer isn't refreshed when the chapter changes, and
it doesn't need to be. What's offloaded isn't in the context, so nothing stale
is relied on, and following the pointer reads the chapter as it is now.
(`sessions.restore` brings back the original entry as it was, which is the
point of restore.)

### 2 · Collapse: replace finished work with what was learned

**Idea.** Work comes in stretches: twelve file reads to understand a module,
a round of trial and error on a failing test. Once a stretch is done, its raw
material is no longer needed, only what was learned from it. The model
replaces the stretch with **its own summary**, and everything after the
stretch stays word for word. This is the main move; the other two are the
fallbacks.

```mermaid
flowchart LR
    subgraph before [Before]
        direction LR
        s0[system] --> u0[user: request] --> c1["assistant<br/>calls c1…c4"] --> r1["results c1…c4"] --> c2["assistant<br/>calls c5…c12"] --> r2["results c5…c12"] --> u2[user: follow-up] --> c3["assistant<br/>calls rewind"]
    end
    subgraph after [After]
        direction LR
        t0[system] --> t1[user: request] --> sm["summary<br/>(the model's own words:<br/>findings, line numbers, ids)"] --> t2["user: follow-up (copy)"] --> t3["assistant: rewind (copy)"]
        t1 -. "branch c1…c12 kept in the tree" .-> x1["assistant calls c1…c4 …"]
    end
    before ~~~ after
```

Two variants:

- **Jump back** drops everything after a point. It's for abandoning a dead
  end: the summary keeps what was tried and why it failed.
- **Collapse a finished request.** At a new request, an earlier request and
  everything done for it (its own collapses, the reply) become one summary of
  what the new work still needs. It's a collapse of collapses: its index lists
  the earlier summaries inside it, each with its own index, so every part
  stays findable. Work made of tasks stays bounded: each task starts from the
  prompt, short summaries of the tasks before, and its own request. It's
  suggested once per finished request, when they take 30% of the window
  (`CONTEXT_BOUNDARY_AT`). If the model goes on without it, the harness
  collapses the finished requests itself after the model's next turn: each
  request and the final reply to it stay word for word, the work in between
  becomes an index. Left to the model alone, it never happened: the model
  went on with the new task, and by the next request a collapse at 80% or a
  compaction had folded the old task in with the new work.

### 3 · Compaction: the safety net

**Idea.** If the model kept working without freeing anything and the context
reaches 85%, the harness steps in. A separate model call summarises the
older part of the work. The history becomes the first entry (the prompt),
that summary, and the most recent entries word for word, so the model doesn't
lose track of what it was doing a moment ago.

```mermaid
flowchart LR
    subgraph before [Before: 85% of the window]
        direction LR
        s0[system] --> e1[entry 2] --> e2[…] --> e3[entry n−k] --> e4["entries n−k+1 … n<br/>(≈15% of the window)"]
    end
    subgraph after [After]
        direction LR
        f0[system] --> sm["summary (automatic)<br/>≤ 8,000 tokens"] --> kk["entries n−k+1 … n (copies)"]
        f0 -. "entries 2 … n−k kept in the tree" .-> o1[entry 2 …]
    end
    before ~~~ after
```

Unlike classic compaction, it keeps the recent tail, it's recorded in the
session document, and the detailed history is still in the tree.

## Dense sessions that talk to each other

The three algorithms do more than keep one session alive. They change what a
long-lived session **is**, and with it how work is shared across sessions.

### Knowledge density

Think of a context as tokens spent per thing known. A fresh session that
reads twelve files to answer one question holds 40k tokens of raw material
for a few facts. After a collapse it holds the facts: the summary of what was
learned, with the line numbers and ids that matter. Repeat that over weeks of
work and the session's context becomes **dense**. Nearly every token is a
conclusion, a decision or a pointer, not raw material. Collapse is what makes
this possible. A classic compaction would also make the context short, but by
lossy averaging, all at once, under pressure. Collapse distils one finished
part at a time, written by the model that just did the work.

```mermaid
flowchart LR
    R["raw work<br/>file reads, searches, attempts<br/><i>low density</i>"] -- "collapse:<br/>keep what was learned" --> D["dense context<br/>conclusions, decisions, ids,<br/>pointers to the detail<br/><i>high density</i>"]
    D -- "next piece of work" --> R
    D -- "commit, weeks of it" --> E["a long-lived expert<br/>on its project, procedure or thread"]
```

So a session owning a project, a procedure or a long thread turns into a
specialist that **already knows**: what the code does, who decided what, what
was tried and failed, where the detail is if it's needed again.

### Ask the session that knows

When work needs knowledge another session holds, the cheap path is not to
rebuild it but to **ask**:

- **Messages between sessions.** `sessions.message { to: "@employee#slug",
  text }` puts a message straight into another session as something to act
  on, and it answers the same way. The question and the answer are short.
  They carry conclusions, not the raw material behind them.
- **Routing to the owner.** The router forwards new requests to the session
  that owns that work (from its decision log), so a follow-up lands where the
  knowledge already is, not in a new session that starts from zero.
- **Forks start warm.** A fork of a dense context (a procedure context, a
  project session) starts out knowing everything it knows. Nothing has to be
  re-read, and every fork shares the same prefix, so the provider's prompt
  cache serves it.
- **Ephemeral runs keep experts small.** A long-lived context handles a
  passing event in a run that's thrown away afterwards, and commits only what
  is worth keeping. It stays dense for months instead of growing with every
  question it answered.

```mermaid
flowchart LR
    subgraph team [Sessions of one employee]
        P["#payments<br/>dense: billing code,<br/>decisions, owners"]
        A["#access-requests<br/>procedure context:<br/>steps, approvers"]
        T["#thread-4711<br/>a person's request"]
    end
    T -- "sessions.message:<br/>where are refunds retried?" --> P
    P -- "retry.ts:214, 3 tries,<br/>Ana owns it" --> T
    T -- "fork for the access step" --> A
```

### Why it's cheaper

Answering "where are refunds retried?" from scratch means a session reads
the code again: tens of thousands of tokens of file reads, every time
someone asks. Asking the session that already collapsed that reading costs
its prompt (mostly a cached prefix) plus a short question and answer. The
knowledge is paid for once, kept dense, and reused by everyone who asks.

| | Fresh session per question | Ask a dense session |
|---|---|---|
| Raw material read | every time | once, then collapsed |
| Tokens per answer | the whole reading again | a cached prefix + a short Q&A |
| What the asker's context gains | raw material it must collapse itself | a conclusion, a few lines |
| Knowledge over time | starts from zero each time | accumulates, and stays dense |

Each session keeps its own slice dense, and what crosses between them is
distilled. That's how a few dense contexts can cover a whole company without
any of them running out of room.

**What the benchmark says so far** ([the benchmark](#benchmark)). Asking the
session that read everything is now the cheapest way to look things up by id:
22–62k for five lookups, against about 280k for a fresh session that reads
them again. Before `sessions.search` it wasn't: one lookup cost 159k, more
than a fresh session's 27–29k. Lookups in other words than the source's are
right in both (one abstention in nine), and somewhat cheaper in the dense
session (257k against 327k), but it still restores 8–17 entries to find
three: word matching can't yet tell a paraphrase. Detail that can't be read again (messages, events, results that
changed) is where only the dense session can answer at all.

## Benchmark

**Current result (2026-10-14).** On one long task, managed is **13–57%
cheaper** on the report than classic compaction, and the gap grows with the
facts the task has to keep: managed's cost stays nearly flat, while classic's
summaries and compactions grow. Managed never lost a fact. Classic lost ones
that a late correction made relevant after they were summarised. Over a
chain of five tasks in one session, managed is **24% cheaper**, with the
same cost per task from the second on and no compaction: the harness
collapses each finished task at the next request. With instructions given
while the work goes on, both follow them and managed is **30% cheaper**.
Lookups by id cost managed **a tenth** of re-reading. Lookups described in
other words are right in both and somewhat cheaper in managed, but not
targeted. On a one-time source, classic couldn't answer follow-ups at all.
Every round, with how we got here and where classic won, is in
**[docs/benchmark.md](docs/benchmark.md)**.

`npm run bench:context` ([packages/evals](packages/evals/README.md#the-context-benchmark))
runs one long task under different strategies, with the same model (Claude
Sonnet 5.5), archive and a 64k window. The task: read a paged incident
archive (20 pages, about three times the window) one page at a time, then
report the SEV1 incidents (corrections on later pages change some), each
with its exact root-cause location and on-call engineer. Afterwards, the
same session is asked about incidents nobody asked about before: by id, and
described in other words. `classic` summarises everything at 85%, with no
notes and no context tools. `managed` is everything as deployed. Figures
are medians of three runs. **Billed-equivalent** weighs tokens by price, in
uncached input tokens: cached reads ×0.1, output ×5.

**More facts to keep** (commit `ddf1143`; [details](docs/benchmark.md#third-round-scaling-the-facts-2026-10-14)):

| SEV1 facts | classic report billed | managed report billed | classic compactions | managed collapses |
|------------|-----------------------|-----------------------|---------------------|-------------------|
| 12 | 312k | **270k** (−13%) | 2 | 3 |
| 40 | 478k (one fact lost in 1 of 3 runs) | **273k** (−43%) | 3 | 3 |
| 80 | 522k | **313k** (−40%) | 3 | 4 |
| 150 | 755k | **325k** (−57%) | 4 | 5 |

**Questions afterwards and instructions during the work** (40 facts):

| | classic | managed |
|---|---|---|
| 5 lookups by id, billed ([`b5597bc`](docs/benchmark.md#lookups-in-other-words-with-query-expansion-and-keywords-2026-10-14)) | 15/15, 297k (re-reads the archive) | 15/15, **23k** |
| 3 lookups in other words ([`b5597bc`](docs/benchmark.md#lookups-in-other-words-with-query-expansion-and-keywords-2026-10-14)) | 9/9, 327k (re-reads 18–20 pages) | 8/9 (1 abstained), 257k, 8–17 restores |
| same 5 by id, fresh session from zero | 281k | |
| one-time source, a detail nobody asked for ([round two](docs/benchmark.md#second-round-2026-10-13)) | 0/3, all abstained | 2/2 |
| two instructions sent mid-task ([`47bc622`](docs/benchmark.md#instructions-during-the-work-2026-10-14)) | 3/3 followed, 488k | 3/3 followed, **340k** (−30%) |

**Chains of tasks** (five in one session, each asking about the task before; [`5898b42`](docs/benchmark.md#chains-with-the-collapse-at-a-new-request-2026-10-14)):

| task | classic billed | managed billed | managed context at end |
|------|----------------|----------------|------------------------|
| 1 | 46k | 47k | 36k |
| 2 | 116k | 83k | 39k |
| 3 | 146k | 82k | 40k |
| 4 | 80k | 84k | 41k |
| 5 | 122k | 87k | 42k |
| whole chain | 507k (504k–809k), 3–5 compactions | **383k** (381k–384k), none | |

Every task right in both arms. Managed answered each question about the task
before with one search and one restore, from the index its collapse left.

Still to test: chains whose tasks build on each other's results,
long-lived sessions that hit the cache over weeks, and search by meaning for
questions phrased differently from the source (query expansion and summary
keywords cut restores from 17–25 to 8–17 per run, not to a few).

## How it works

The code is in `packages/runner/src/context-window.ts` (pure decisions),
`packages/runner/src/runner.ts` (when they run) and
`packages/sessions/src/sessions.ts` (`offload`, `restore`, `rewind`,
`compact`).

### The loop

Before every model call the runner measures the request and decides what to
do:

```mermaid
flowchart TD
    A[Tool results appended] --> B{Result over<br/>TOOL_RESULT_MAX_CHARS?}
    B -- yes --> O1[1 · Offload automatically:<br/>pointer with head + tail preview]
    B -- no --> C
    O1 --> C[Render history, estimate tokens]
    C --> D{"≥ 85% of window<br/>or provider said too long?"}
    D -- yes --> E[3 · Automatic compaction]
    E -- ok --> F
    E -- failed --> G{Still doesn't fit?}
    G -- yes --> P[Pause the run<br/>with a clear reason]
    G -- no --> F
    D -- no --> F{Crossed a threshold<br/>not yet noted?}
    F -- "70%" --> N[Context note: size + the biggest<br/>finished stretches and results,<br/>with ready rewind / offload calls]
    F -- "80%" --> NN[Instruction as the next user turn:<br/>free space before going on]
    F -- no --> M
    N --> M[Model call]
    NN --> M
    M --> T{Model calls}
    T -- "sessions.rewind" --> R[2 · Collapse]
    T -- "sessions.offload" --> O2[1 · Offload]
    T -- "sessions.compact" --> K[3 · Compaction with<br/>the model's own summary]
    T -- other tools --> A
```

| Percent | Setting | What happens |
|---------|---------|--------------|
| any | `TOOL_RESULT_MAX_CHARS` (20,000) | oversized results are offloaded as they arrive |
| new request | `CONTEXT_BOUNDARY_AT` (30) | finished earlier requests take ≥ 30% of the window: a note with ready calls to collapse each whole; still there after the model's next turn, the harness collapses them |
| 70% | `CONTEXT_NOTES` | an advisory `system` note with up to three suggestions |
| 80% | `CONTEXT_NEAR_AT` | a `user` turn: free space now (collapse, or compact with your own summary) |
| 85% | `CONTEXT_COMPACT_AT` | automatic compaction before the next model call |
| over the window | — | compaction is tried once more; if it fails, the run pauses |

- **Measuring.** The window comes from the model name (a table of known
  models, 128k otherwise) or `MODEL_CONTEXT_TOKENS`. Tokens are estimated
  from the request's characters, using the chars-per-token ratio measured at
  the run's last model call (3.5 before the first).
- **Notes don't nag.** Each threshold is noted once. It re-arms only after the
  context falls 15 points below it (a compaction or a big collapse), not on
  the small dips an offload causes. Notes are `transient`: they describe the
  context as it was, so a collapse or compaction never copies them into the
  part it keeps. A note never goes between a tool call and its result.
- **At a new request** (`earlierTasks`), the history before the run's own
  request is split into finished requests: each from its message to the entry
  before the next one (the harness's notes don't count towards its size). If
  they take `CONTEXT_BOUNDARY_AT` (30%) of the window, the run's first call
  gets a note naming the biggest, with ready `sessions.rewind { from, to,
  summary }` calls. It fires once per finished request: the note records the
  requests it named, and a later request gets one only if some finished
  request hasn't been named yet. Requests a note named that are still there
  after the model's next turn (or at the next run, for an earlier run's note)
  the harness collapses itself (`boundaryCollapse`): one stretch from the
  first to the last, each request and its final reply carried word for word
  after the summary, the rest indexed, no model call. Before a run's first
  model call, sizes use the previous run's measured tokens per character
  (dense text can run half the default 3.5 characters a token). The first entry (the prompt) is never part of a request, so it
  stays first, and the cached prefix is the prompt plus the earliest summary.
- **Picking suggestions** (`contextSuggestions`). Walk the history up to the
  latest tool-call turn (that's still current work). Group consecutive
  tool-call turns into stretches; notes between them don't break a stretch,
  a message does. Drop stretches with a call still waiting for its result.
  Rank stretches and single results by estimated tokens, drop anything under
  2% of the window, and keep at most three: mostly stretches, plus the
  biggest single result.

### Offload

- **Automatic:** a result longer than `TOOL_RESULT_MAX_CHARS` is stored in
  full and kept in the history as its first 3,000 and last 1,500 characters,
  with the instruction to call `sessions.restore { entryId, offset, length }`
  to read pieces, or without them to put the whole result back. Results with
  images are left alone.
- **By the model:** `sessions.offload { entryId, text }`, optionally pointing
  to a docs chapter it wrote first. Offloading an entry that is already a
  pointer changes nothing and says so (`alreadyOffloaded: true`), rather than
  failing.
- **In the tree:** a `pointer` entry is created next to the original, with
  the same tool call id, so the history is still a valid tool exchange. The
  entries after it are re-created on top with the same content hashes, which
  is cheap, but the cached prefix is invalid from the pointer on. That's why
  it's best on older, larger entries.

### Collapse

- **Named by tool call ids.** Every tool result the model sees starts with
  `[call <id>]`, so it can say `sessions.rewind { from: "c1", to: "c12",
  summary }`. The notes hand it ready-made calls.
- **Tool calls stay whole.** A stretch never splits a call from its results,
  and a call still waiting for its result can't be collapsed. Kept results
  whose call was collapsed bring a copy of their assistant entry with only
  those calls.
- **Any point.** The stretch may lie in earlier runs of a continuing session.
- **Jump back:** `sessions.rewind { from, summary }` without `to`.
- **In the tree:** a `summary` entry hangs off the entry before the stretch,
  and the entries after the stretch are re-created on top of it.

### Compaction

```mermaid
sequenceDiagram
    participant R as Runner
    participant M as Model
    participant S as Sessions
    R->>R: tokens ≥ 85% of window (or provider said too long)
    R->>R: compactionCut: keep the latest ≈15% of the window,<br/>never starting at a tool result
    R->>M: history up to the cut + COMPACTION_PROMPT (no tools)
    alt summary returned
        M-->>R: summary
        R->>S: compact(run, summary, keepFrom)
        R->>S: add a line under "## Compactions" in the session document
        R->>M: the next model call, on the compacted history
    else summary call failed
        M-->>R: error
        R->>R: carry on, and pause the run if the request can't fit
    end
```

- **The summary prompt** asks for the goal and who asked, decisions, the
  current state, what's left, and verbatim whatever the rest needs (line
  numbers, quotes, figures, ids, paths, links), in about 2,000 words.
- **The kept tail:** 15% of the window (`CONTEXT_COMPACT_KEEP`), or of the request when
  that's smaller. It never starts with a tool result: a result whose call is
  summarised is summarised with it.
- **Recorded:** the summary entry is marked `automatic`, the session document
  keeps the latest five compactions under "Compactions", and
  `sessions.contents` lists it with ready `restore` calls for the entries it
  replaced.
- **Provider quirks:** if a provider refuses the summary call without the tool
  definitions, it's retried once with them.
- **A summary cut off at its limit** (8,000 tokens) is asked for again with
  twice the room. If it's still cut, it's kept with a note saying its end is
  missing, rather than silently losing it.
- **A history change that fails** (a rewind, offload or compaction that can't
  be applied) leaves the history as it was and tells the model; the run goes
  on. Only an outage stops it, to be retried.
- **By the model:** `sessions.compact { summary }`, which the 80% instruction
  offers as an alternative to collapsing.
- **Before a run, at a size** (`compactBeforeRun`): a session that every run
  re-reads can be compacted before a run's first model call once its history
  (what follows the prompt; tool definitions don't count) is over a number of
  tokens, far below 85% of the window. Live, counting the prompt and tools too
  compacted a task whose prompt alone came near the size at every firing, to
  free a few thousand tokens. The server uses it for a
  scheduled task's own session (`TASK_COMPACT_TOKENS`, 50k): an hourly task
  that continued one session re-read every earlier run at every call, so each
  of its runs cost several times the usual one. The same summary call, kept
  tail and record; the `context.compacted` event says `beforeRun`. A run
  woken from a wait counts as starting again when its last model call was
  over an hour ago (`COLD_CACHE_MS`): the prompt cache is cold, so every call
  would re-read the whole history at full price.

### Run modes

All three change the **run's** history, even when they reach into earlier
runs. A continuing run commits it, so the session carries on from the shorter
history. An ephemeral run (router, triggers) leaves the session as it was.

### Settings

| Variable | Default | |
|----------|---------|---|
| `MODEL_CONTEXT_TOKENS` | from the model table, else 128k | the window |
| `CONTEXT_COMPACT_AT` | 85 | percent for automatic compaction; 0 turns it off |
| `CONTEXT_NEAR_AT` | 80 | percent for the "free space now" turn; 0 turns it off |
| `CONTEXT_NOTES` | 70 | percents for the advisory notes, comma-separated; `off` turns them off |
| `CONTEXT_BOUNDARY_AT` | 30 | percent of the window finished earlier requests must take for the note at a new request and the harness's collapse after it; 0 turns both off |
| `CONTEXT_COMPACT_KEEP` | 0.15 | share of the window an automatic compaction keeps verbatim; 0 summarises everything |
| `TOOL_RESULT_MAX_CHARS` | 20000 | automatic offload of big results; 0 turns it off |
| `TASK_COMPACT_TOKENS` | 50000 | a scheduled task's continuing session is compacted before a run once its history (after the prompt, tools not counted) is over this size; 0 turns it off |

The 8,000-token summary limit is a runner option (`compactSummaryMaxTokens`).
