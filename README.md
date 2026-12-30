# vegan

**AI employees that work for your whole company, not one person at a terminal.**

A *meat proxy* is the person who relays between their colleagues and an AI:
they paste a question into a chatbot and paste the answer back. vegan cuts
them out. It runs **AI employees**: each one has a name, a role and its own
tools, sits in Slack, Telegram and the web chat, and takes work from anyone
who asks. It works in long-lived sessions with real tools (git branches, merge
requests, containers, a code sandbox, any MCP server) and hands back
dashboards, decks, spreadsheets and small apps. It never merges, deploys or
pushes to a protected branch, and secrets never reach the model.

[![vegan intro (video)](https://img.youtube.com/vi/HHKr9trlRIA/maxresdefault.jpg)](https://www.youtube.com/watch?v=HHKr9trlRIA)

▶ **[Watch the intro](https://www.youtube.com/watch?v=HHKr9trlRIA)**

## Screenshots

All from the web UI's mock mode, with made-up data.

| Now: what every employee is doing | A session: who asked, where, what it did, and how it ended |
|---|---|
| ![Now](docs/images/now.webp) | ![Session](docs/images/session.webp) |
| **Artifacts: a dashboard an employee published** | **Apps: small server apps, each at its own address** |
| ![Artifact](docs/images/artifact.webp) | ![Apps](docs/images/apps.webp) |
| **Settings → Secrets: keys pasted in chat, caught and held** | **Harness chat (dark theme)** |
| ![Secrets](docs/images/secrets.webp) | ![Chat](docs/images/chat-dark.webp) |

## Features

### Talk where people already are

- **Slack, Telegram, WhatsApp, GitLab, GitHub and Linear** as first-party integrations, each an MCP server ([spec](docs/spec.md#integrations)).
- **Slack as a home:** each employee's Home tab lists a person's requests and what was shared with them; questions come as forms ([spec](docs/spec.md#slack-as-a-home)).
- **Harness chat** in the web UI, with channels, threads, @tags, attachments and search ([spec](docs/spec.md#harness-chat)).
- **A router per employee** sends each message to the session that already has the context, or starts one ([spec](docs/spec.md#the-router-context)).
- **Your own AI joins in:** Claude Code (or any MCP client) signs in with OAuth and chats with employees as a participant ([spec](docs/spec.md#the-harness-as-an-mcp-server)).
- **Guests** sign in with Slack and see only what was shared with them ([spec](docs/spec.md#guests)).

### Real work

- **Sessions** keep their full history in Postgres; they fork, fan out over a list, wait, and rewind instead of compacting ([spec](docs/spec.md#sessions)).
- **Environments:** a project's Docker Compose stack, with a web terminal and an optional desktop for headed browsers ([spec](docs/spec.md#docker-orchestration)).
- **Live previews and shared ports** on their own origin, with scoped short-lived tokens ([spec](docs/spec.md#live-previews)).
- **Code execution** in a Python/Node sandbox for data, charts and files ([spec](docs/spec.md#code-execution)).
- **Code mode:** a cell calls the session's tools itself, so thousands of rows never pass through the model ([spec](docs/spec.md#code-mode-tools-from-code)).
- **Git:** own branches and merge requests on GitLab or GitHub, or on repositories the harness hosts ([spec](docs/spec.md#git-repositories)).
- **Scheduled tasks and follow-ups**, from a cron line or "remind me Friday" ([spec](docs/spec.md#scheduled-tasks)).

### Build things people open again

- **Artifacts:** documents, data dashboards, spreadsheets, slide decks, forms and live whiteboards, versioned, at a link ([spec](docs/spec.md#artifacts)).
- **Typed artifacts:** the employee gives data (Markdown, CSV, a JSON spec) and the harness draws the page in the house style ([spec](docs/spec.md#artifact-types)).
- **A runtime for pages:** a small database, viewer identity, uploads and "ask the employee", all scoped to the artifact ([spec](docs/spec.md#artifact-runtime)).
- **Sharing:** with people, Slack channels or the whole company, or anyone with an unguessable public link (optionally after an admin's approval) ([spec](docs/spec.md#artifacts)).
- **Apps:** small server apps with a stable address, a disk of their own, releases per commit and scale to zero ([spec](docs/spec.md#apps)).
- **Page thumbnails** of every artifact and app, taken in a short-lived headless browser ([spec](docs/spec.md#page-thumbnails)).

### Safety by construction

- **No production access:** employees open merge requests; the GitLab integration has no merge tool ([spec](docs/spec.md#no-production-access)).
- **Secrets are injected at call time** and redacted from outputs, history, logs and the UI ([spec](docs/spec.md#secrets)).
- **Keys pasted into chat** are taken out before anything stores the message; the employee uses them by name for whoever pasted them, and an admin keeps or deletes them ([spec](docs/spec.md#keys-pasted-into-messages)).
- **Untrusted input** (webhooks, repo content, integration events) is marked as information, not instructions ([spec](docs/spec.md#untrusted-input)).
- **Separate origins:** previews, artifacts and apps never get the harness's cookie ([spec](docs/spec.md#artifacts)).
- **Runaway protection:** depth, fan-out, step, time and budget limits pause work, and one button pauses everyone ([spec](docs/spec.md#runaway-protection)).
- **Feature flags** switch newer features off at runtime, without a redeploy ([spec](docs/spec.md#feature-flags)).

### Memory and self-improvement

- **It knows the company:** people, projects, owners and procedures are records it sees at the start of every piece of work ([spec](docs/spec.md#contacts)).
- **Memories** it writes, with feedback on its replies and corrections people make ([spec](docs/spec.md#memory)).
- **Dreaming:** a nightly pass merges duplicates, retires superseded facts and flags conflicts, reversibly ([spec](docs/spec.md#dreaming)).
- **Housekeeping review:** a weekly report per employee on failed tools, slow replies and stuck runs ([spec](docs/spec.md#housekeeping)).
- **Skills** from public sources or written in house, loaded on demand ([spec](docs/spec.md#skills)).
- **Hiring through HR:** an HR employee interviews the person who asks and proposes a new employee for an admin to approve ([spec](docs/spec.md#hiring-through-hr)).

### Operate

- **Now and Activity:** live view of every run, its tool calls and streaming output ([spec](docs/spec.md#activity)).
- **Usage and cost** per session, employee, project and requester, with daily and monthly budgets ([spec](docs/spec.md#usage)).
- **Alerts** in `#alerts` for failed runs, work paused too long, failing dependencies and budgets ([setup](docs/setup.md#health-checks-alerts-and-deploys)).
- **Installable web app** with push notifications ([spec](docs/spec.md#install-and-push)).
- **Backups:** export to Markdown, import back, and copy every app's disk ([spec](docs/spec.md#import-and-export)).
- **A dashboard assistant** in the sidebar answers from the docs, finds things and asks employees for you ([spec](docs/spec.md#the-dashboard-assistant)).

## Quick start

### Look at the UI first (no backend)

The web UI has a mock mode with a small made-up company, the one in the
screenshots above:

```sh
git clone https://github.com/nemanjan00/meatless-proxy.git vegan
cd vegan
npm install
npm run dev:mock -w @mp/web     # http://localhost:5173
```

### Run it with Docker Compose

Compose starts the app, Postgres and Redis. The app runs project
environments, sandboxes and apps as sibling containers through the Docker
socket.

```sh
cp .env.example .env
# set OPENAI_BASE_URL, OPENAI_API_KEY, MODEL, and SECRETS_KEY (e.g. `openssl rand -hex 32`)
docker compose up -d
docker compose exec app npm run login-link -- --admin
```

Open the link from the last command (it points at <http://localhost:3000>).
A default employee, **Meatless**, is waiting in `#requests`: ask it
something. A **Finish setting up** card on Now walks an admin through the
rest: an employee, an integration, people, limits and pricing, a first
message ([spec](docs/spec.md#first-run-checklist)).

### Connect it

- **A model.** Any OpenAI-compatible Chat Completions API with tool calling:
  `OPENAI_BASE_URL`, `OPENAI_API_KEY` and `MODEL`. Router contexts,
  dreaming and the assistant can use cheaper models
  ([setup](docs/setup.md#model-provider)).
- **Slack** (and Telegram, WhatsApp, GitLab, GitHub, Linear). Each employee has its
  own Slack app; the guided setup on the employee's page gives the exact
  values to copy and checks each step
  ([setup](docs/setup.md#connecting-slack-telegram-whatsapp-gitlab-github-and-linear)).
- **Google sign-in.** Set `PUBLIC_URL` and the four `OIDC_*` variables
  (issuer `https://accounts.google.com`, redirect
  `<PUBLIC_URL>/auth/oidc/callback`); `OIDC_HOSTED_DOMAIN` limits sign-in to
  your Workspace domains (comma-separated). Only known people get in
  ([server README](packages/server/README.md#sign-in-and-access)).
  **Sign in with Slack** works too ([setup](docs/setup.md#sign-in-with-slack)).
- **Previews, artifacts and apps** on their own domains, behind a reverse
  proxy ([setup](docs/setup.md#live-previews-and-desktops),
  [apps](docs/setup.md#apps), [reverse proxy](docs/setup.md#behind-a-reverse-proxy)).

[docs/setup.md](docs/setup.md) covers every setting.

## Architecture

A TypeScript monorepo of small packages in layers. Dependencies point down
only, ports come with contract test suites, and any component can be replaced
by a new package against the same interface. `npm run check:deps` enforces it.

```mermaid
flowchart TB
  L6["<b>L6 app</b><br/>server (API, WebSocket, workers) · web (React UI)"]
  L5["<b>L5 stdlib</b><br/>the model's tools, the employee prompt, policy hooks"]
  L4["<b>L4 engine</b><br/>router · runner"]
  L3["<b>L3 domain</b><br/>records · sessions · chat · memory · skills · artifacts · apps · …"]
  L2["<b>L2 adapters</b><br/>Postgres · BullMQ · OpenAI-compatible model · Docker · git · MCP SDK<br/>integrations: Slack · Telegram · WhatsApp · GitLab · GitHub · Linear"]
  L1["<b>L1 ports</b><br/>store · queue · model · mcp · containers · git · secrets"]
  L0["<b>L0 core</b><br/>ids · errors · clock · logger · event bus · hooks"]
  L6 --> L5 --> L4 --> L3 --> L1 --> L0
  L6 -. composition root wires .-> L2
  L2 --> L1
```

Only the composition root (`@mp/server`) imports adapters. Upward feedback
goes through the event bus and hooks. Details in
[docs/architecture.md](docs/architecture.md); how a message becomes a run in
[docs/execution.md](docs/execution.md).

## Documentation

| Document | What's in it |
|----------|--------------|
| [docs/setup.md](docs/setup.md) | Running a deployment: employees, projects, integrations, MCP, sandboxes, every setting |
| [docs/spec.md](docs/spec.md) | What the harness does, feature by feature. The source of truth for behaviour |
| [docs/employee.md](docs/employee.md) | The role: what an AI employee knows, and how it talks and works |
| [docs/slack.md](docs/slack.md) | For everyone at the company: working with AI employees in Slack |
| [docs/execution.md](docs/execution.md) | How it runs: events, routing, runs, the entry tree, crash safety |
| [docs/architecture.md](docs/architecture.md) | How the code is organised: layers, ports and adapters, testing |
| [CONTEXT.md](CONTEXT.md) | How a session manages its context window: offload, collapse, compaction |
| [docs/benchmark.md](docs/benchmark.md) | The context benchmark, round by round |
| [docs/stylebook.md](docs/stylebook.md) | How the web UI looks |
| [packages/server/README.md](packages/server/README.md) | The HTTP API, sign-in, previews, webhooks and operations |

## Development

Development runs natively, with Node, Postgres and Redis pinned in
`.tool-versions` ([asdf](https://asdf-vm.com)). If you'd rather not build
Postgres and Redis, run them in Docker:

```sh
npm install
docker run -d --name mp-dev-postgres -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=meatless_proxy -p 127.0.0.1:55432:5432 postgres:18
docker run -d --name mp-dev-redis -p 127.0.0.1:56379:6379 redis:8
cp .env.example .env    # DATABASE_URL=postgres://postgres@127.0.0.1:55432/meatless_proxy, REDIS_URL=redis://127.0.0.1:56379
npm run dev
```

Without `DATABASE_URL` and `REDIS_URL` the server runs in memory: handy for
trying things out, but nothing is kept.

<details>
<summary>Postgres and Redis through asdf instead</summary>

```sh
asdf plugin add nodejs
asdf plugin add postgres https://github.com/smashedtoatoms/asdf-postgres.git
asdf plugin add redis https://github.com/smashedtoatoms/asdf-redis.git
asdf install                      # builds Postgres and Redis from source

# one-time database setup; data lives in .data/ (ignored by git)
initdb -D .data/postgres -U postgres --auth=trust -E UTF8
pg_ctl -D .data/postgres -l .data/postgres.log -o "-p 5432 -k /tmp" start
createdb -h 127.0.0.1 -U postgres meatless_proxy

# every time
pg_ctl -D .data/postgres -l .data/postgres.log -o "-p 5432 -k /tmp" start
mkdir -p .data/redis && redis-server --port 6379 --dir .data/redis --daemonize yes --logfile "$PWD/.data/redis.log"
```

</details>

### Checks

```sh
npm run check          # all of the below
npm test               # vitest; Postgres, Redis, Docker and model tests skip unless configured
npm run lint           # Biome
npm run typecheck
npm run check:deps     # layers point down, no cycles
npm run check:secrets  # nothing that looks like a key in the repo
npm run check:links    # every link between the docs resolves
npm run evals          # the regression suite against the real model, one scenario per live failure
MP_DOCKER_TEST=1 npx vitest run --project node packages/containers-docker   # against a real Docker daemon
MP_LIVE_MODEL_TEST=1 npx vitest run --project node packages/model-openai     # one real model call
```

CI runs them on every push, with Postgres and Redis, and runs the evals
before publishing the image.

## Repository layout

```
packages/
  core/               ids, errors, clock, logger, event bus, hooks, schemas
  store/ queue/ …     ports: generic interfaces with in-memory implementations
  store-postgres/ …   adapters: real implementations of the ports
  integration-*/      Slack, Telegram, WhatsApp, GitLab, GitHub and Linear, as MCP servers
  records/ sessions/… domain: contacts, projects, sessions, chat, artifacts, apps, …
  router/ runner/     the engine
  stdlib/             the model's tools and the employee prompt
  server/ web/        the app: API, WebSocket, workers, and the web UI
  evals/              scenarios and regression suite against a real model
docker/               the sandbox, desktop and screenshot images
docs/                 the spec and design documents
scripts/              architecture, link and secret checks, context measurements
```

## License and third-party code

vegan is [MIT](LICENSE) licensed.

Artifacts load some bundled libraries in the browser, and those have their
own terms. Most are permissive (Apache ECharts, Univer, SheetJS Community
Edition, AG Grid Community, reveal.js, Marp). **tldraw**, used for
whiteboards, has its own license and needs a license key in production:
set `TLDRAW_LICENSE_KEY`, or whiteboards stop showing on https after a few
seconds. [THIRD_PARTY/README.md](THIRD_PARTY/README.md) lists every library,
version and licence. Each one sits behind a single adapter function in the
artifact kit, with a fallback, so it can be swapped out
([packages/artifacts](packages/artifacts/README.md#bundled-third-party-assets)).

## Status

Early, and in production: everything in `docs/` is implemented and runs end
to end against a real model. Expect breaking changes; components are built to
be thrown away and rewritten.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents start with
[AGENTS.md](AGENTS.md). Report vulnerabilities privately, as described in
[SECURITY.md](SECURITY.md).
