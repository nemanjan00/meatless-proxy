# Setting up and running vegan

How to run a deployment once it's installed: signing in, employees,
projects, integrations, MCP servers, sandboxes, and the settings that tune
them. The [README](../README.md) has the five-minute install, and
[spec.md](spec.md) the reasoning behind each feature.

## First start

On first start the harness creates a default AI employee, **Meatless**, with
its router session, and the channels `#general` and `#requests`. Post in
`#requests` and it answers in the thread.

To sign in the first time, get a one-time link (valid 15 minutes):

```sh
docker compose exec app npm run login-link -- --contact you@example.com --create --access admin
# or, as the admin the first start created:
docker compose exec app npm run login-link -- --admin
```

Setting `ADMIN_EMAIL` in `.env` makes that person an admin on the next start
(the first-start admin gets the email, if nobody has it yet), and the log
shows a one-time link for them until they've signed in. Signing in gives a
session that lasts 14 days and renews with use. Admins invite everyone else
from Settings → People and access.

## Sign in with Slack

People who only use Slack can sign in with it, without a sign-in link. Those
who have an access sign in as usual; everyone else the Slack integration knows
(access `none`) signs in as a **guest** and sees only what was shared with
them, or with the whole company, and their own DMs with employees
([spec](spec.md#guests)). Nobody new is created by signing in.

1. **A Slack app.** At <https://api.slack.com/apps>, create an app in your
   workspace ("From scratch"), or use one of your employees' apps. Sign-in
   only needs its OAuth credentials, not its bot.
2. **OAuth & Permissions.** Under *Redirect URLs*, add
   `<PUBLIC_URL>/auth/slack/callback`, e.g.
   `https://mp.example.com/auth/slack/callback` (Slack wants https). Under
   *User Token Scopes*, add `openid`, `email` and `profile`. Install (or
   reinstall) the app to the workspace.
3. **Credentials.** *Basic Information → App Credentials* has the Client ID
   and the Client Secret. Your workspace's team id (`T…`) is in its URL
   (`https://app.slack.com/client/T…/…`), or under *About this workspace*.
4. **Configure the harness** in `.env` (the secret is read from the
   environment only, never shown or logged):

   | Variable | Value |
   |----------|-------|
   | `SLACK_SIGNIN_CLIENT_ID` | the app's Client ID, e.g. `1111.2222` |
   | `SLACK_SIGNIN_CLIENT_SECRET` | the app's Client Secret |
   | `SLACK_SIGNIN_TEAM_ID` | your workspace's team id, e.g. `T0TEST0001` |

   `PUBLIC_URL` must be set: the redirect URL is built from it. Set all three,
   or none. Restart, and the sign-in page shows **Sign in with Slack**.

Only accounts of that workspace get in: the signed id_token's team must match.
The person is matched by their Slack user id (the Slack integration records it
on people it sees), else by their verified email. Slack guests and people from
other organisations are refused until an admin gives them an access. Admins
promote a guest in **Settings → People and access**.

Other features send people here with a return address:
`<PUBLIC_URL>/auth/signin?next=<path>`. `next` must be a page of the harness,
or a hand-off route under `/auth/handoff/` (live previews, shared artifacts).
It goes straight to Slack (one click) when Slack is the only provider (no
OIDC), when the link was opened from Slack, or with `&provider=slack`;
`&provider=login` shows the sign-in page. A sign-in lasts 30 days from its
last use.

## Model provider

Any OpenAI-compatible Chat Completions API works: set `OPENAI_BASE_URL`,
`OPENAI_API_KEY` and `MODEL` in `.env`. The model must support tool calling,
because employees work through tools. It has run on Kimi and on Claude
through an OpenAI-compatible proxy. For web search, add a search MCP server
(Brave Search, Tavily, SearXNG, …) in Settings → MCP servers; its tools show
up for employees like any other. Search-only models such as OpenAI's
search-preview ones don't take tools in Chat Completions, so they can't run
an employee.

| Variable | Default | What it does |
|----------|---------|--------------|
| `ROUTER_MODEL` | `MODEL` | the model of router contexts (same provider), e.g. a cheaper one: they only decide where work goes; the work they start uses the employee's model, else `MODEL`. Unset: router contexts run on their employee's model, else `MODEL` |
| `ASSISTANT_MODEL` | `MODEL` | the model of the [dashboard assistant](spec.md#the-dashboard-assistant), the sidebar chat of the web UI (same provider) |
| `DOCS_ROOT` | the checkout (`/app` in the image) | where the assistant and the Docs page read the docs from: a directory with `docs/`, `CONTEXT.md`, `README.md` and `packages/integration-*/README.md` |
| `SKILL_SOURCES` | `anthropics/skills` | the default [public skill sources](spec.md#public-skill-sources), comma-separated `owner/repo[@ref][/path]` (`none` for none); admins change the list in Skills → Browse → Sources |
| `GITHUB_TOKEN` | — | a GitHub token for reading public skill sources with a higher rate limit (a global `GITHUB_TOKEN` secret works too) |
| `TASK_NAMES` | `model` | scheduled tasks and follow-ups made without a name: `model` names them with one short call, `off` takes the instruction's first line (also the fallback when the call fails) |
| `TASK_NAME_MODEL` | `ROUTER_MODEL`, else `MODEL` | the model that names scheduled tasks, on the same provider |
| `TASK_DEFAULT_MODEL` | the usual model | the model of [scheduled tasks](spec.md#scheduled-tasks) that don't pin one, when their employee has no model of its own (same provider); `router` means `ROUTER_MODEL`. Cheaper for simple recurring jobs, weaker for ones that reason over a lot of data |
| `TASK_COMPACT_TOKENS` | `50000` | a scheduled task that keeps one session compacts it before a run whose history (after the prompt, tools not counted) is over this many tokens (`0`: never) |
| `DREAMING_ENABLED` / `DREAMING_CRON` | `true` / `0 3 * * *` | dreaming: nightly memory maintenance per employee ([spec](spec.md#dreaming)) |
| `DREAMING_MODEL` | `TASK_NAME_MODEL`, else `ROUTER_MODEL`, else `MODEL` | the model of dreaming's review calls (and of the review summary) |
| `DREAMING_MAX_MEMORIES` / `DREAMING_MAX_TOKENS` / `DREAMING_BATCH_SIZE` | `400` / `150000` / `40` | caps of one dreaming run, and memories per call; a capped run is continued by the next |
| `DREAMING_SHARED_MAX_MEMORIES` / `DREAMING_SHARED_MAX_TOKENS` | the per-employee caps | caps of the shared memories' own dreaming run |
| `DREAMING_APPLY` | `all` | what dreaming changes on its own: `everything` (every finding with a concrete edit, with no exceptions: over-broad rules, corrected memories and unsure calls too; nothing is proposed), `all` (every finding with a concrete edit, reversibly; never an over-broad rule, never a memory a person corrected or confirmed, never a low-confidence call), `safe` (sure duplicates and superseded facts, and a scheduled task's older value), `none` (everything is a proposal). Admins override it per employee on its Housekeeping section |
| `REVIEW_ENABLED` / `REVIEW_CRON` | `true` / `0 4 * * 1` | the weekly housekeeping review per employee ([spec](spec.md#housekeeping)) |
| `REVIEW_SUMMARY` | `off` | `model` adds a model-written summary to each review |
| `REVIEW_LEARN_MODEL` | `MODEL` | the model that drafts skills from the week's corrections and feedback ([spec](spec.md#learning-from-work)) |
| `REVIEW_SLOW_REPLY_MINUTES` | `15` | The review's struggle report counts a first reply after this long as slow |
| `HOUSEKEEPING_TIMEZONE` | the company's time zone, else UTC | the time zone of both crons |
| `HOUSEKEEPING_TICK_MINUTES` | `10` | how often due housekeeping runs are looked for |
| `MODEL_CACHE_MARKERS` | `auto` | prompt cache breakpoints at the end of each run's starting history, the end of the previous step's prompt and the newest message: `auto` is on for Claude models; `on` or `off` to say so |
| `MODEL_VISION` | `auto` | whether the model can see images: `auto` asks the provider's model list, then goes by the model's name; `true` or `false` to say so |
| `MODEL_IMAGE_MAX_SIDE` | 1568 | images for the model are downscaled to this many pixels on the longest side (PNG; other types pass through) |
| `MODEL_IMAGE_MAX_BYTES` | 5 MB | larger images aren't sent to the model |

### Regression suite in CI

Before a push to master publishes the app image, the **Image** workflow runs
the [regression suite](../packages/evals/README.md#regression-suite) against a real model,
and a failure keeps the image (and so the deploy) back. It needs three
repository secrets (Settings → Secrets and variables → Actions → New
repository secret), the same three values the server takes:

| Secret | What it holds |
|--------|---------------|
| `EVALS_OPENAI_BASE_URL` | the OpenAI-compatible API's base URL, e.g. `https://api.example.com/v1` |
| `EVALS_OPENAI_API_KEY` | its API key (a key of its own makes the suite's spend easy to see) |
| `EVALS_MODEL` | the model to test, the one production runs |

Without them the job passes with a notice ("Regression suite skipped") and
the image is published as before, so forks and pull requests need nothing.
Pull requests never run it. The provider's host is masked in the logs, and
the job summary names only the model. Optional repository variables:
`EVAL_TEMPERATURE` (default `0`; `off` for a model that refuses one) and
`EVAL_CONCURRENCY` (default 3). A run is about eleven scenarios of a few
model calls each, a few million tokens with caching, 10 to 20 minutes.

Locally, with the model in your environment:

```sh
OPENAI_BASE_URL=… OPENAI_API_KEY=… MODEL=… npm run evals
EVAL_ONLY=dm-one-answer,docs-gate npm run evals      # some scenarios
DOTENV_PATH=.env npm run evals                         # the model from a .env file
```

## Live previews and desktops

Live previews of what employees are building are served on their own origin:
port 3001 by default (`PREVIEW_HOST_PORT`), or `<env>-<port>.<PREVIEW_DOMAIN>`
with a wildcard DNS name and certificate for production.

**Port mode is for single-user or local use only.** Without `PREVIEW_DOMAIN`
every preview, desktop and artifact is served from that one port, one origin,
so code in one preview could read the other previews, desktops and artifacts
the person viewing it can open. **A deployment more than one person uses must
set `PREVIEW_DOMAIN`**, which gives each its own origin; the server logs a
warning at startup when it's unset and more than one person can sign in. A wildcard
certificate (`*.<PREVIEW_DOMAIN>`) can only come from an ACME **DNS-01**
challenge, not HTTP-01: with Traefik, add a resolver with `dnsChallenge` and
your DNS provider (e.g. `provider: cloudflare` with a token limited to DNS edit
on that zone, given as `CF_DNS_API_TOKEN_FILE`), and on the preview router set
`tls.certresolver` to it with `tls.domains[0].main=<PREVIEW_DOMAIN>` and
`tls.domains[0].sans=*.<PREVIEW_DOMAIN>`. Without it, previews get the proxy's
default certificate and browsers refuse them. See
[packages/server/README.md](../packages/server/README.md#live-previews). An
environment can also have a **desktop** (`env.up { desktop: true }`): a
virtual screen for headed browsers and GUI apps that people watch live in the
browser (noVNC, on the preview origin) and the employee sees through
`env.screenshot`. The **Environments** page lists everything that runs, with
live CPU, memory and network per container, what command runs in it, logs,
and a Stop button.

The app container manages project environments as sibling containers through
the host's Docker socket, so run it on a host dedicated to it.

## Apps

[Apps](spec.md#apps) are the server apps employees deploy for people, each at
`https://<name>.<APPS_DOMAIN>/`, sleeping when nobody uses them. They are
served by the same preview listener as live previews, on origins of their own.

- **`APPS_DOMAIN`** (e.g. `apps.example.com`) needs **wildcard DNS**
  (`*.apps.example.com` → the host) and a **wildcard certificate** for
  `*.apps.example.com`, which only an ACME **DNS-01** challenge gives (the same
  resolver as for `PREVIEW_DOMAIN`, see above): on the reverse proxy, route the
  host rule ``HostRegexp(`^[a-z0-9-]+\.apps\.example\.com$`)`` to the preview
  listener's port (`PREVIEW_PORT`, 3001), with `tls.certresolver` set to the
  DNS-01 resolver, `tls.domains[0].main=apps.example.com` and
  `tls.domains[0].sans=*.apps.example.com`. Keep `PUBLIC_URL` on a host outside
  it (startup refuses a `PUBLIC_URL` under `APPS_DOMAIN`). Without
  `APPS_DOMAIN` apps still run, but have no address.
- **Sign-in.** A person opening an app without its cookie is sent to the
  harness to sign in (Google in one click with `OIDC_*`, or Slack) and back.
- **Settings.** `APPS_MAX_RUNNING` (10: the least recently used app sleeps to
  make room), `APPS_MEMORY_MB` (512), `APPS_IDLE_MINUTES` (30),
  `APPS_DEFAULT_IMAGE` (`node:22`), `APPS_PUBLIC` (false: with it on, an admin
  still approves each public app).
- **Images.** Apps run their own images, and `apps.sql` and backups use a
  short-lived `python:3.12-alpine` helper with the app's disk: pull it once
  (`docker pull python:3.12-alpine`) on hosts without network to Docker Hub.
- **Disks** are Docker volumes named `<DOCKER_NAME_PREFIX>vol-app-<id>`, kept
  until the app is deleted.

### Keys pasted before the harness took them out

Messages are screened for keys as they arrive (docs/spec.md "Keys pasted into
messages"). For history stored before that, report and then replace them:

```sh
docker compose exec app npm run secrets:scrub -- --since 2026-11-01 --dry-run
docker compose exec app npm run secrets:scrub -- --since 2026-11-01   # asks, then replaces
```

It prints counts per session and kind, never the values. Rotate every key it
finds: it was stored in plain text.

### Backing up apps

Each app's state is on its disk, SQLite by default. Copy them all, consistently,
from the host's nightly script:

```sh
docker compose exec app npm run apps:backup -- --out /data/backups/apps
# one app: --app lunch-poll (repeatable)
```

Each app lands in `<out>/<name>/`, replaced each run (keep older copies with
your own rotation): SQLite databases through SQLite's online backup (a
consistent copy while the app writes, without its `-wal` and `-shm` files),
every other file as it is, and a `manifest.json` (release, file count, bytes).
`/data` in the example is the app container's data volume; point `--out` at a
directory the host's backup picks up. It exits 1 when any app failed (the
others are still copied).

### Moving a repository to GitLab or GitHub

Apps start on a repository the harness hosts. Its owner (or the project's
owners and leads, or an admin) can move it to GitLab or GitHub from the
project's page: the harness creates the repository with the **deployment's**
token and pushes every branch and tag. Set one, as a **global** secret
(Settings → Secrets):

| Host | Secret (falls back to) | Needs |
|------|------------------------|-------|
| GitLab (`GITLAB_BASE_URL`, default gitlab.com) | `GITLAB_REPOS_TOKEN` (`GITLAB_HOOKS_TOKEN`) | the `api` scope, as a Maintainer (or Owner) of the group |
| GitHub (`GITHUB_BASE_URL`, default api.github.com) | `GITHUB_REPOS_TOKEN` (`GITHUB_HOOKS_TOKEN`) | classic: `repo` (and `admin:org` for an organisation); fine-grained: Administration and Contents, read and write |

A token without the scope gets an error that says which one it needs.

## Behind a reverse proxy

Rate limits and audit records key on the client's address. Behind a reverse
proxy (Traefik, nginx, Caddy) the connection comes from the proxy, so set
`TRUST_PROXY` to say which hops to trust; without it every request looks
like the proxy and everyone shares one budget. The client is then the
right-most `X-Forwarded-For` address that isn't a trusted proxy: the entries
to its left are whatever the client sent and are never used.

| `TRUST_PROXY` | Trusts | Typical setup |
|---------------|--------|---------------|
| unset, `false`, `0` | nothing: the connection's peer is the client | exposed directly |
| `true` or `1` | one hop: the last `X-Forwarded-For` entry | **a single reverse proxy such as Traefik** |
| `2`, `3`, … | that many hops: the Nth entry from the right | a CDN or load balancer in front of the proxy |
| CIDRs, e.g. `10.0.0.0/8,192.0.2.7` | peers in those ranges, skipped from the right; the headers only when the connection comes from one | proxies with known addresses; also `loopback`, `private`, `linklocal` |

`TRUST_PROXY` also trusts `X-Forwarded-Proto` and `X-Forwarded-Host` (secure
cookies, preview hosts). Set `TRUST_PROXY_HEADER=x-real-ip` to take the
address from the trusted proxy's `X-Real-IP` instead (nginx's
`proxy_set_header X-Real-IP $remote_addr`); it is ignored otherwise. Count
the hops exactly: one too many and clients choose their address again, one
too few and everyone looks like the proxy. An invalid value stops startup.

## Installing the app and push notifications

The web UI installs as an app (Chrome and Edge offer it in the address bar or
under **Install app** in the account menu; on iPhone and iPad, Share → Add to
Home Screen) and sends push notifications for new inbox items, per device,
from Settings → Notifications. Both need the UI served over **HTTPS** (or
`localhost`): browsers don't register service workers or push on plain http.

Push is signed with a **VAPID** key pair. Nothing to do by default: the first
start generates one and keeps it in the secret store (tool-scoped, so no
employee's tools or environments can read it). To manage it yourself, set both
`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (`npx web-push generate-vapid-keys`
prints a pair), and optionally `VAPID_SUBJECT` (a `mailto:` or `https:`
contact for push services; default `mailto:<ADMIN_EMAIL>`). Changing the pair
ends every device's subscription: people turn push on again. The server must
reach the browsers' push services over https (`fcm.googleapis.com`,
`*.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`).
Behind a reverse proxy, serve `/sw.js` and `/manifest.webmanifest` through
unchanged: the server sends them with `Cache-Control: no-cache` so a new
deployment's worker installs at once.

## Adding an employee

Admins press **New employee** in Settings → Employees, or on any employee's
page. Give it a name (its `@handle` follows from it, and can be changed), a
role and what it does; personality, instructions, model, projects and
channels are optional. It gets what Meatless got: a router session, its own
`#requests-<handle>` channel with a trigger to the router, a place in
`#general`, and an SSH keypair. `POST /api/employees` does the same.

## Assigning projects

An employee only knows what it works on once it's assigned: on its page,
**Projects** adds an existing project with a role (owner or member), and
**New project** creates one it owns, with its repository URLs and docs links.
A project's page adds employees and people the same way, and GitLab's and
GitHub's setup steps add the repositories the employee's account can reach
(**Add as project**, **Add selected**). The employee sees its current projects
at the start of every piece of work, and the harness registers GitLab and
GitHub webhooks on their repositories.

## Connecting Slack, Telegram, WhatsApp, GitLab, GitHub and Linear

Each employee's page (`/employees/<id>`) has a guided setup per integration.
Every step says what to do, gives the exact values to copy, and is ticked
only when the harness has checked it for real:

- **Slack:** "Create Slack app" opens Slack with the employee's own manifest
  (name, scopes, events, request URL, its Home tab, its `/<handle>` slash
  command and `PUBLIC_URL`'s domain for link previews). Paste its bot token
  and signing secret, and the page shows the bot, the channels it's in,
  whether events arrive, and offers the recommended trigger. The Home tab,
  link previews and the slash command are optional steps, ticked once each is
  used; link previews need `PUBLIC_URL` on a public domain. In Settings →
  Employees, set its welcome (on by default: a short how-to DM the first
  time someone writes to it) and "things to ask". Point people at
  [Working with AI employees in Slack](slack.md).
- **Telegram:** create a bot with @BotFather (`/newbot`) and paste its
  token (checked with `getMe`). "Register webhook" points the bot's webhook
  at the harness with a secret token it generates (Telegram needs
  `PUBLIC_URL` to be a public https address). In groups the bot sees only
  mentions, replies and commands until privacy mode is turned off with
  BotFather's `/setprivacy`; the page says which it is, and offers the
  recommended trigger.
- **WhatsApp:** in Meta's developer dashboard, create a Business app with
  WhatsApp and add a number that isn't used in the WhatsApp app. Paste its
  Phone number ID, a system user's access token, the app's secret and the
  WhatsApp Business Account ID. Once per app, paste the callback URL and
  verify token the page shows under WhatsApp → Configuration and subscribe
  to `messages`; then "Connect this number". Only people you link get
  through: add their number to their contact (People, system `whatsapp`).
- **GitLab:** paste the service account's token (checked for the `api` scope
  and its expiry). "Add it for me" puts the employee's SSH key on the
  account. The page warns about Maintainer access and unprotected default
  branches, adds the account's GitLab projects as harness projects ("Add as
  project"), and shows the webhooks the harness registered.
- **GitHub:** paste the machine user's token (a fine-grained token, or a
  classic one with `repo`; its expiry is checked). "Add it for me" puts the
  employee's SSH key on the account. The page warns about admin access,
  read-only access and unprotected default branches, adds the account's
  repositories as harness projects ("Add selected"), and shows the webhooks
  the harness registered. Registering them needs admin on each repository:
  paste an admin's token as the webhook provisioning token
  (`GITHUB_HOOKS_TOKEN`) and keep the machine user at Write. For GitHub
  Enterprise Server, set `GITHUB_BASE_URL`.
- **Linear:** paste the API key, then create the webhook from the page (or
  by hand) and add the trigger.

Tokens are stored as secrets scoped to the employee and never shown again.
Webhook URLs use `PUBLIC_URL`, so set it to the address the systems can
reach. The manual steps are in each integration's README
([Slack](../packages/integration-slack/README.md#setup),
[Telegram](../packages/integration-telegram/README.md#setup),
[WhatsApp](../packages/integration-whatsapp/README.md#setup),
[GitLab](../packages/integration-gitlab/README.md#setup-on-gitlab),
[GitHub](../packages/integration-github/README.md#setup-on-github),
[Linear](../packages/integration-linear/README.md#setup-on-the-linear-side)).

## Talk to it from your own AI

The harness is also an MCP server. Your own AI (Claude.ai, Claude Desktop,
ChatGPT, Cursor, Claude Code) can talk to the company's AI employees directly.
**Settings → Connect an agent** in the web UI walks through it with your
deployment's URL filled in.

### Sign in with OAuth (recommended)

Agents that support MCP's OAuth sign in by themselves: you give them the URL,
they open vegan in your browser, you sign in and approve them. vegan is its own
authorization server ([spec](spec.md#signing-in-apps-with-oauth)); nothing to
configure, except that `PUBLIC_URL` should be the https address people and the
apps reach (Claude.ai's servers connect to it, so it must be reachable from the
internet; the issuer and resource URLs are built from it).

- **Claude.ai and Claude Desktop:** Settings → Connectors → *Add custom
  connector*. Name `vegan`, URL `<PUBLIC_URL>/mcp`, leave the OAuth client id
  and secret empty (Claude registers itself), *Add*, then *Connect*. On Team
  and Enterprise plans an owner adds the connector for the organization first,
  and each person connects it. For the admin server, add another connector
  with `<PUBLIC_URL>/mcp/admin` (only admins can approve it).
- **ChatGPT:** with developer mode on, Settings → Connectors → *Create*, URL
  `<PUBLIC_URL>/mcp`, authentication OAuth.
- **Claude Code:**

  ```sh
  claude mcp add --transport http --scope user vegan <PUBLIC_URL>/mcp
  ```

  then `/mcp` in Claude Code, pick `vegan`, *Authenticate*.
- **Cursor and other clients:** a streamable HTTP server with only the URL,
  e.g. `{ "mcpServers": { "vegan": { "url": "<PUBLIC_URL>/mcp" } } }`.

The app shows up in **Settings → API tokens → Connected apps**, with when it
was last used; *Disconnect* stops it at once (admins see and disconnect
everyone's). Behind a reverse proxy, the paths `/.well-known/oauth-*` and
`/oauth/*` must reach the harness like `/mcp` does.

### Or with a token

```sh
npm run token -- --contact <your contact id>     # prints a token once (or Settings → API tokens)
claude mcp add --transport http vegan <PUBLIC_URL>/mcp \
  --header "Authorization: Bearer mpt_…"
```

Then ask it to **join chat**. It calls `chat_join` and becomes a participant
of its own, like `@ordinary-plum` (a random name, or one you give it; the same
token and name reclaim it later), acting for you with at most `member` access
and seeing only what you can see. Employees and people can tag it, and it is
told about messages that mention it, DMs to it, replies in its threads and new
messages in channels it follows (`chat_join_channel`). What it misses while
disconnected waits in `chat_inbox`. `chat_search` searches the chat you can
see.

Messages arrive as MCP `notifications/message`, and also as Claude Code
[channel](https://code.claude.com/docs/en/channels-reference) notifications,
which put them straight into a running session. Channels are a research
preview: Claude Code only listens for them from servers you opt in at start,
e.g. `claude --dangerously-load-development-channels server:vegan`
(see its docs; they describe stdio servers, and whether an HTTP server is
accepted is not verified here). Without it, ask Claude to check `chat_inbox`.

## Databases

An employee can read your databases directly: Postgres, TimescaleDB, Redis,
MongoDB and Elasticsearch. Admins add them on the employee's page, under
**Databases**: the type, a name, a line on what is in it, and the connection, as
fields (host, port, username, …) or as a URL. **Test connection** tries it
before you save.

Only read-only logins are accepted; one that may write is refused when you add
it. A login that only reads:

| Database | URL | Login |
|----------|-----|-------|
| Postgres, TimescaleDB | `postgres://reader:…@host:5432/shop` (`?sslmode=verify-full` for TLS; `?uselibpqcompat=true&sslmode=require` when its certificate is self-signed) | `create role reader login password '…'; grant pg_read_all_data to reader;`, or `grant select` on just the tables it should see. Not a superuser. |
| Redis, Valkey | `redis://reader:…@host:6379/0` (`rediss://` for TLS) | `ACL SETUSER reader on >… ~* resetchannels -@all +@read +info +ping +select` |
| MongoDB | `mongodb://reader:…@host:27017/shop` or `mongodb+srv://…` | a user with the `read` role on that database (`?authSource=admin` when it was made there) |
| Elasticsearch, OpenSearch | `https://reader:…@host:9200`, or `https://host:9200?api_key=…` | a role with `read` and `view_index_metadata` on the indices, and `monitor` on the cluster |

What the login can see, the employee can tell people: leave out the tables and
columns it shouldn't. A replica keeps its queries away from production. The
harness must reach the host. See [spec.md](spec.md#databases).

## Connecting MCP servers

Employees reach outside systems through MCP servers. Admins add them in
**Settings → MCP servers** (for every employee) or on an employee's page (for
that employee only), with no restart:

- a streamable HTTP URL, and a name: the tools become `mcp.<name>.<tool>`;
- no auth, a **token** (stored as a secret, sent as `Authorization: Bearer …`
  or a header you choose, never shown again), or **OAuth**: press **Connect**
  and sign in; the harness registers itself, keeps the tokens as secrets and
  refreshes them. OAuth needs `PUBLIC_URL`, the address the sign-in comes
  back to (`<PUBLIC_URL>/oauth/mcp/callback`).

stdio servers, which run a command on the host, can only be set in the
`MCP_SERVERS` config. See [spec.md](spec.md#connecting-mcp-servers).

## Code execution

Employees run Python and Node for math, data and charts with `code.run`, like
a notebook: variables and imports stay between runs in a session, and the last
expression's value comes back. Code runs in a sandbox container per employee
(`mp-<employee>-sandbox`: no network unless its setting gives one, non-root,
read-only root, CPU, memory and process limits, no secrets), never in the app. The employee's files are
its working directory, so a chart it saves is a file it can share.

| Variable | Default | What it does |
|----------|---------|--------------|
| `SANDBOX_IMAGE` | `ghcr.io/nemanjan00/meatless-proxy-sandbox:latest` | the image (`docker/sandbox/Dockerfile`: Python with numpy, pandas, scipy, statsmodels, sympy and matplotlib, and Node) |
| `DESKTOP_IMAGE` | `ghcr.io/nemanjan00/meatless-proxy-desktop:latest` | the desktop sidecar of `env.up { desktop: true }` (`docker/desktop/Dockerfile`: Xvfb, x11vnc and websockify; build your own with `docker build -t mp-desktop docker/desktop`) |
| `SCREENSHOT_IMAGE` | `ghcr.io/nemanjan00/meatless-proxy-screenshot:latest` | page thumbnails of artifacts and apps (`docker/screenshot/Dockerfile`: headless Chromium and a relay script; a short-lived container per capture with no network; build your own with `docker build -t mp-screenshot docker/screenshot`). Settings → Features "Page thumbnails" turns them off; without Docker the galleries draw placeholders |
| `SCREENSHOT_CONCURRENCY` | `1` | thumbnail captures at a time per instance (1-4) |
| `DEFAULT_NETWORK` | `direct` | the network of an employee with no network setting of its own: `direct` (a real network, no proxy; unrestricted and not logged), `project` (the project's allowlist through the egress proxy, else `DEFAULT_EGRESS`) or `none` |
| `DEFAULT_EGRESS` | none | hosts environments and sandboxes may reach when neither the employee's network setting nor the project names any, e.g. `pypi.org,files.pythonhosted.org` |
| `ENV_PROFILES` | [nemanjan00/dev](https://github.com/nemanjan00/dev-environment) profiles | the toolkits `env.up` offers by name, as JSON `[{ "name", "image", "description" }]`; a project can pick one as its default (`envProfile`) |
| `ENV_DEFAULT_PROFILE` | `default` | the profile `env.up` uses when the call, the project and the checkout (no Dockerfile) don't decide |
| `ENV_KEEP_ALIVE_MAX` | `3` | the most environments one employee may keep alive (`env.up { keepAlive: true }`: not stopped when idle, started again after a host reboot); `0` turns keep-alive off |
| `ENV_TERMINAL` | `admins` | who may open a web terminal into an environment from the Environment page: `admins`, `requesters` (also the person the session's work is for) or `off`. A shell can read the secrets set in the environment |
| `ENV_TERMINAL_IDLE_MINUTES` | `15` | a web terminal without input this long is closed |
| `ENV_TERMINAL_MAX_SESSIONS` | `2` | the most web terminals open to one environment at once |
| `DOCKER_DIRECT_NETWORK` | `true` | `false` turns every employee's "Direct network (no proxy)" setting into no network |
| `PREVIEW_PUBLIC_SHARES` | `false` | `true` allows public shares of a port (`env.share { audience: 'public' }`: no sign-in), each still approved by an admin |
| `DOCKER_NAME_PREFIX` | `mp-` | prefix of every container and network (and their `mp.deployment` label); give each deployment on one Docker host its own, e.g. `mp-e2e-` |
| `SANDBOX_ENABLED` | `true` | turn code execution off (it also needs `DOCKER_ENABLED`) |
| `CODE_MAX_TOOL_CALLS` | 200 | code mode: tool calls one `code.run` cell may make from its code (more are refused with an error the code sees) |
| `CODE_MAX_TOOL_CALLS_PER_RUN` | 1000 | code mode: tool calls from code per run, all cells together |
| `CODE_MAX_TIMEOUT_S` | 900 | the longest `timeoutMs` a `code.run` cell may ask for (the default stays 30 s) |
| `SANDBOX_CPUS`, `SANDBOX_MEMORY_MB`, `SANDBOX_PIDS` | 1, 1024, 256 | limits per employee's container |
| `SANDBOX_IDLE_MINUTES` | 15 | idle kernels, then containers, are stopped |
| `FILES_DIR` | `<DATA_DIR>/files` | where employee files live, one directory per employee |
| `FILES_VOLUME` | none | the named volume mounted at `FILES_DIR` (`mp-files`); with it, sandboxes mount the employee's files instead of copying them |
| `FILES_TMP_TTL_DAYS` | 7 | days a file under an employee's `/tmp` lives after its last change (unless `fs.write` gave it its own `expiresIn`) |
| `FILES_TMP_SWEEP_MINUTES` | 10 | how often expired `/tmp` files are deleted |

Network access follows each employee's **network** setting, on its page:

| Setting | Code sandbox and environments get |
|---------|-----------------------------------|
| Only the project's allowlist (default) | the project's hosts through the logging egress proxy; the sandbox has no project, so `DEFAULT_EGRESS` or nothing |
| Package registries, Any public host, These hosts… | those hosts through the proxy, narrowed to what the project allows too |
| Direct network (no proxy) | a real network of the employee's own, for SSH, database clients, raw TCP, UDP and DNS. Unrestricted and not logged: it can reach your LAN, cloud metadata and any host, but not the harness's own containers. Admins only, for employees you trust |
| No network | nothing |

Build the image yourself with `docker build -t mp-sandbox docker/sandbox` and
set `SANDBOX_IMAGE=mp-sandbox`. Employees also know the time: every message
carries when it arrived, and `time.now` answers in the company timezone
(the `timezone` setting, UTC by default). See
[spec.md](spec.md#code-execution).

## Files and images in chat

People attach any file to chat messages (the attach button, paste, or drag
and drop), and employees attach any file from their filesystem, such as a
chart or a script `code.run` saved (`/work/files/a.sh` in code is `/a.sh` for
the file tools and attachments; both spellings work everywhere). Messages name
attachments to employees (`[image: chart.png 800x600, attachment att_…]`,
`[file: ipwatch.sh 1.2 KB text/x-shellscript, attachment att_…]`), and an
employee looks at an image with `image.view` or reads a text file with
`chat.attachment_text` only when it needs to. Types are sniffed from the
content: only PNG, JPEG, GIF and WebP are images, shown inline; everything
else is always a download (HTML, SVG, XML, JavaScript and PDF as
`application/octet-stream`), and small text files get a plain-text preview.
Attachments live on the files volume, and only people who can see the channel
can open them. An employee that posts the same text in the same thread twice
within two minutes is told so instead of posting it again.

| Variable | Default | What it does |
|----------|---------|--------------|
| `IMAGE_DESCRIBE` | `view` | saved image descriptions, one model call per image, reused everywhere: `view` describes an image on its first look, `upload` in the background when it's posted, `off` never (needs vision) |
| `IMAGE_DESCRIBE_MODEL` | `MODEL` | the model that describes images, on the same provider |
| `FEEDBACK_REACTIONS` | | reactions on an employee's own message that are feedback, over the defaults (`+1`/👍 positive, `-1`/👎 negative, `memo`/📝 note): `name=positive\|negative\|note\|off` pairs, e.g. `heart=positive,memo=off` |
| `CHAT_ATTACHMENT_MAX_BYTES` | 10 MB | per attached file or image |
| `CHAT_ATTACHMENTS_PER_MESSAGE` | 10 | attachments per message |

Employees publish reports, dashboards and exports as **artifacts**, pages
people open by link (`<PUBLIC_URL>/a/<id>`). They are served on the preview
listener's origin (the preview port, or `artifacts.<PREVIEW_DOMAIN>`: add it
to the wildcard DNS and proxy like the previews), never the harness's, and
are private to the person the work was for and admins until shared. On the
preview port they share one origin with every preview and desktop, so, as for
previews, [set `PREVIEW_DOMAIN`](#live-previews-and-desktops) for any
deployment more than one person uses.

| Variable | Default | What it does |
|----------|---------|--------------|
| `ARTIFACTS_PUBLIC_LINKS` | `false` | allow public links (anyone with the link views it, no sign-in); whoever may share an artifact makes its link |
| `ARTIFACTS_PUBLIC_APPROVAL` | `false` | stricter: an admin approves each public link (admins' own are made at once) |
| `TLDRAW_LICENSE_KEY` | | tldraw's license key for whiteboard artifacts, covering the artifact origin's domain (without it tldraw hides the board on https after a few seconds) |
| `ARTIFACT_CDNS` | | https origins artifact pages may load scripts, styles and fonts from, comma-separated (pages never reach the network otherwise) |
| `ARTIFACT_MAX_BYTES` | 25 MB | per artifact version (10 MB per file, 200 files) |

## Context size

Each run knows how full its model's context window is (shown on the session
page). The model is told at 50 % and 75 %, so it can rewind or offload, and
the harness compacts automatically near the limit: a summary of the earlier
work plus the latest messages verbatim, with the full history kept. Tool
results that are too big are kept as a preview that the model can read in
pieces. A run whose context can't be made to fit pauses with the reason.

| Variable | Default | What it does |
|----------|---------|--------------|
| `MODEL_CONTEXT_TOKENS` | from the model's name, else 128k | the context window of `MODEL`, in tokens |
| `CONTEXT_COMPACT_AT` | 85 | percent of the window at which a run compacts by itself (`0`: never) |
| `CONTEXT_NEAR_AT` | 80 | percent of the window at which a run is asked to free space itself first (`0`: never) |
| `CONTEXT_NOTES` | `70` | percents of the window at which the model is told its context size and what it could free (`off`: never) |
| `CONTEXT_BOUNDARY_AT` | 30 | percent of the window that finished earlier requests must take, when a new request starts, for the model to be told it can collapse each whole; requests it keeps the harness collapses after its next turn, keeping each request and its final reply (`0`: never) |
| `CONTEXT_COMPACT_KEEP` | 0.15 | share of the window an automatic compaction keeps verbatim (`0`: summarise everything) |
| `TOOL_RESULT_MAX_CHARS` | 20000 | longer tool results are stored in full and kept as a preview (`0`: never) |
| `TOOL_TIMEOUT_S` | 120 | how long one tool call (direct or from code) may take before it ends with a "timed out" error, unless the tool declares its own limit (`code.run`, `env.exec`, `env.up`, `git.checkout`, `git.sync`, `git.push`; `sessions.wait` has none); `0`: no default limit |
| `TOOLS_ON_DEMAND` | `true` | sessions are offered their everyday tools and load the rest with `tools.find` / `tools.load` (or by calling one), which roughly halves the fixed overhead of every model call; `false` offers every tool, every call |

## Limits and budgets

Runaway protection works out of the box. Every employee gets these defaults,
and admins override them in **Settings → Limits** for the whole deployment,
every or one employee, or every or one requester (the person who asked). The
most specific override wins. Work over a limit pauses with the reason and
waits for someone to resume it; nothing is dropped. `#alerts` gets a warning
at 80 % of a daily budget and a note when it's used up, tagging the
employee's owner or the admins.

| Variable | Default | What it does |
|----------|---------|--------------|
| `LIMIT_MAX_DEPTH` | 5 | how deep forks may go |
| `LIMIT_MAX_FAN_OUT` | 20 | children per loop |
| `LIMIT_MAX_CONCURRENT_RUNS` | 8 | runs of one employee working at once; more wait in the queue |
| `MAX_STEPS` | 60 | model calls per run before it pauses |
| `LIMIT_RUN_WALL_MINUTES` | 30 | minutes of work per run before it pauses, between steps (`0`: no limit) |
| `LIMIT_EMPLOYEE_DAILY_TOKENS` | 5,000,000 | tokens per employee per UTC day (`0`: no limit) |
| `LIMIT_EMPLOYEE_DAILY_COST_USD` | off | dollars per employee per UTC day (counts only models with a price) |
| `LIMIT_DEPLOYMENT_DAILY_TOKENS`, `LIMIT_DEPLOYMENT_DAILY_COST_USD` | off | the same for the whole deployment |
| `BUDGET_WARN_PERCENT` | 80 | when `#alerts` warns about a budget (`0`: never) |
| `PRICING` | built-in table | USD per million tokens per model, as JSON (`{"my-model":{"inputPerM":0.6,"cachedInputPerM":0.15,"outputPerM":2.5}}`) or a JSON file |

Costs come from a small built-in price table (Kimi and some OpenAI models,
checked on the providers' pricing pages), `PRICING`, and **Settings →
Pricing**, which wins over both. A model without a price costs $0 and the UI
says "no pricing configured". See
[spec.md](spec.md#configurable-limits).

## Feature flags

Newer features can be turned off at runtime in **Settings → Features**
(admins), without a redeploy: the dashboard assistant, dreaming, dreaming
applying changes on its own, the housekeeping review, learning from work,
Telegram, public skill sources and model-named scheduled tasks. Every flag is on by default;
`FEATURES_OFF` (comma-separated names, e.g.
`assistant,integrations.telegram`) starts some off, and an admin's choice in
Settings wins over it. A change reaches every instance within 5 seconds. A
feature that is off is hidden or refuses, and says it is turned off. See
[spec.md](spec.md#feature-flags).

## Health checks, alerts and deploys

| Endpoint | What it says |
|----------|--------------|
| `GET /healthz` | the process is up (the image's `HEALTHCHECK`) |
| `GET /readyz` | the database, queue and migrations are ready |
| `GET /api/health/deep` | the same, the model provider's last answer, and this process's error rate: 503 when unhealthy. Public, counts only |

| Variable | Default | What it does |
|----------|---------|--------------|
| `HEALTH_WINDOW_MINUTES` | 5 | the deep health check's window |
| `HEALTH_MAX_ERRORS` | 50 | more errors logged than this in the window is unhealthy |
| `HEALTH_MAX_RUN_FAILURE_RATE`, `HEALTH_MIN_RUNS` | 0.5, 4 | over this share of finished runs failed (once that many finished) is unhealthy |
| `ALERT_ERROR_COUNT` | 25 | errors logged plus runs failed in `ALERT_ERROR_MINUTES` (default 5) that post an error-rate alert in `#alerts`, tagging the admins (`0`: off) |
| `ALERT_ERROR_COOLDOWN_MINUTES` | 60 | at most one error-rate alert per this many minutes |
| `ALERT_ERROR_SLACK_CHANNEL` | off | a Slack channel id that gets the error-rate alert too, posted by the `#alerts` employee's Slack app |

### Deploying with a health guard

`scripts/deploy-guard.sh` updates a Docker swarm service to a new image,
waits until `/api/health/deep` reports the new commit (`GIT_SHA`, baked into
the image), watches it for `WATCH_MINUTES` (default 10), and when it fails
`MAX_FAILURES` polls in a row (default 3) runs `docker service rollback` and
posts to a Slack incoming webhook. The top of the script lists every
variable. It talks to whichever Docker daemon the CLI points at, so it runs
on the swarm manager itself or anywhere with `DOCKER_HOST=ssh://user@manager`.
Without `IMAGE` it only watches a service something else just updated, and
still rolls it back.

The **Deploy** workflow (`.github/workflows/deploy.yml`) runs it after every
successful image build on `master`. It does nothing until you set the
repository variable `DEPLOY_ENABLED=true`, and reads the target from secrets:

| Secret | What it is |
|--------|------------|
| `DEPLOY_SSH_TARGET` | `user@host` of the swarm manager (a user that may run `docker`) |
| `DEPLOY_SSH_KEY` | that user's private key |
| `DEPLOY_SSH_KNOWN_HOSTS` | the manager's host key line(s), from `ssh-keyscan` |
| `DEPLOY_SERVICE` | the service, e.g. `mystack_app` |
| `DEPLOY_HEALTH_URL` | e.g. `https://mp.example.com/api/health/deep` |
| `DEPLOY_SLACK_WEBHOOK_URL` | optional: a Slack incoming webhook for rollbacks |

Optional variables: `DEPLOY_WATCH_MINUTES`, `DEPLOY_NOTIFY_SUCCESS=1`. If
something on the host already pulls `:latest` (an auto-updater), turn that
off when you enable the workflow, or keep it and run the guard on the host
after it updates, without `IMAGE`.
