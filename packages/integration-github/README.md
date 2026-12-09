# @mp/integration-github

The first-party GitHub integration ([spec: Integrations](../../docs/spec.md#integrations)), the counterpart of
[@mp/integration-gitlab](../integration-gitlab/README.md) for repositories on GitHub. Employees push their own branches
over SSH with their own key, open pull requests, and hear about Actions runs and review comments on them. **They never
merge** ([no production access](../../docs/spec.md#no-production-access)).

It has three parts, all behind one factory:

- **Tools**: an MCP server (`mcp.github.<tool>`) over the REST API v3, with GraphQL where REST can't (draft state,
  resolved review threads).
- **Events in**: GitHub webhooks, verified and turned into events with a subject, an actor and a dedupe key.
- **Identity**: `resolveUser(login)` for matching GitHub users to contacts through `{ system: 'github', id: <login> }`.

## API

- `createGithubIntegration({ secrets: { token, webhookSecret }, baseUrl?, fetch?, clock?, logger?, retry? })` returns a
  `GithubIntegration`, which is the `Integration` from `@mp/mcp` plus `client`.
  - `name`: `'github'`.
  - `createMcpServer()`: a new SDK `McpServer` with the tools below. Connect one per client.
  - `handleWebhook({ method, headers, body, query })`: `{ status, body, headers, events }`.
  - `resolveUser(login or numeric id)`: `{ handle: { system: 'github', id: <login> }, email?, name?, displayName?,
    bot? }` (the email is the user's *public* email; `displayName` is the login when the name differs; `bot` for
    `Bot` accounts, `…[bot]` logins and `ghost`), or `null`.
  - `baseUrl` defaults to `https://github.com` (API at `https://api.github.com`). For GitHub Enterprise Server, pass the
    instance's web address (`https://ghe.example.com`): the API is at `<baseUrl>/api/v3` and GraphQL at
    `<baseUrl>/api/graphql`.
  - `retry`: `{ maxRetries (3), retryBaseMs (500), retryMaxMs (30 000), timeoutMs (30 000 per attempt) }`.
- `createGithubClient(opts)`: the client, with `get`, `getText`, `post`, `patch`, `put`, `delete`, `request`,
  `paginate` (it follows `Link: rel="next"`) and `graphql`. It sends the token only as `Authorization: Bearer` with
  `X-GitHub-Api-Version: 2022-11-28`, and redacts it from errors and logs. It retries 408, 429, 5xx, secondary rate
  limits (a 403 with `Retry-After` or an exhausted `X-RateLimit-Remaining`) and network errors with exponential backoff,
  honouring `Retry-After` and `X-RateLimit-Reset`. After the last retry it throws `UnavailableError`. Other 4xx throw
  `MpError('integration_request')` with `details.status` and GitHub's message and field errors; GraphQL errors throw the
  same (`NOT_FOUND` as status 404).
- `createGithubHooks(client)`: repository webhooks, for the harness only (never an MCP tool, so the model can't touch
  them). The client's token needs admin on the repository (or the classic `admin:repo_hook` scope).
  - `listRepoHooks(repo)`.
  - `ensureRepoHook(repo, { url, secret, events?, secretKnownFor? })` → `{ action: 'created' | 'updated' |
    'unchanged', hook, changed, removedDuplicates }`. Finds ours by URL and creates it when it's missing. Otherwise it
    repairs the events (`HOOK_EVENTS` by default), `active`, `content_type: json` and `insecure_ssl` (verification on
    unless the URL is `http:`), and removes other hooks with the same URL. It never creates a second one. GitHub never
    returns a hook's secret, so it is set again on every update unless `secretKnownFor` is the id of the hook it was
    last set on.
  - `removeRepoHook(repo, id | { url })` → how many were removed (a missing hook is fine).
- `HOOK_EVENTS`: `push`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`,
  `issues`, `workflow_run`, `workflow_job`, `check_run`. `insecureSslFor(url)`.
- `githubRepoPath(repoUrl, baseUrl?)`: the `owner/repo` of a repository URL on this GitHub (https, with anything after
  it like `/pull/12`, `git@host:owner/repo.git`, `ssh://git@host:port/owner/repo.git`; github.com always counts), or
  `null`.
- `assertNotMerging(method, path, body?)`: the guard the client runs before every request (see below).
- `repoRef(repo)`, `apiUrlOf(baseUrl)`, `graphqlUrlOf(baseUrl)`, `nextLink(link)`, `handleGithubWebhook(req, secret)`,
  `mapGithubEvent(kind, body)`, `verifyGithubSignature(header, body, secret)`, `dedupeKey(headers, body, kind)`,
  `TOOL_NAMES`, `LIMITS`.

## Never merging

This is the hard rule, and it's enforced three times:

1. **No tool can merge.** There is no merge, approve or auto-merge tool, and no tool takes an argument that could merge
   (the SDK drops unknown arguments such as `merge_method`). The tests check this.
2. **The client refuses it.** `assertNotMerging` throws `DeniedError` before sending any request that would merge,
   approve, set auto-merge or write a branch through the API: `PUT …/pulls/:n/merge`, `POST …/merges`,
   `…/merge-upstream`, a review with `event: APPROVE`, a pull request body with `merge_method`, `auto_merge` or
   `merged`, any write to `…/contents/…` or `…/git/refs|commits|trees|blobs`, and the GraphQL mutations
   `mergePullRequest`, `enablePullRequestAutoMerge`, `enqueuePullRequest`, `mergeBranch`, `addPullRequestReview`,
   `submitPullRequestReview`, `createCommitOnBranch`, `updateRef(s)`, `createRef`, `deleteRef` and
   `updatePullRequestBranch`. Commits reach GitHub only through `git.push`, where the harness checks the branch.
3. **GitHub refuses it.** The machine user has the **Write** role, and the default branch has a branch protection rule
   or ruleset that requires a pull request with an approval and doesn't let the machine user bypass it (set this up
   below). It doesn't depend on the model or on this code.

## Tools

`repo` is `owner/name` everywhere, and `number` a pull request's or issue's number. Results are compact JSON, and
errors come back as `isError` results with `{ error, code, status? }`.

| Tool | What it does |
|------|--------------|
| `get_repo` | default branch, SSH and HTTPS clone URLs, visibility, the token's permissions |
| `list_branches` | branches with their last commit, `protected` and `default`; `search`, `limit` |
| `get_file` | a file's raw content at `ref` (default: the default branch): up to `max_bytes` (15,000 characters) cut at a line with `next: "start_line N reads on"`, a range (`start_line`, `end_line`), or only the lines matching `grep`, numbered; binary files are reported, directories refused |
| `list_tree` | files and directories at `path` and `ref`, optionally `recursive` (the git tree API) |
| `create_pull_request` | `head_branch`, `base_branch` (default: the default branch), `title`, `description`, `draft`, `labels`, `reviewers` and `assignees` by login (problems with the last three come back as `warnings`, the pull request stays) |
| `update_pull_request` | `title`, `description`, `labels` / `add_labels` / `remove_labels`, `draft` (GraphQL), `base_branch`; `state` (close or reopen) only for its own pull requests (author is the token's user), never merge |
| `get_pull_request` | the pull request with diff stats (files, additions, deletions), its checks state and failed jobs, the count of unresolved review threads and the first 20 of them (comment id, author, body, path, line), read with GraphQL, or every top-level review comment when GraphQL isn't allowed |
| `list_pull_requests` | by `state` (`open` by default, `closed`, `merged`, `all`), `author`, `head_branch`, `base_branch`, `search` |
| `pull_request_changes` | the diffs per file, within a budget (60 KB total, 20 KB per file), or one file by `path` |
| `comment_pull_request` | a comment in a pull request's conversation |
| `comment_with_files` | a comment linking files from the employee's own files on the harness's Files page (`commentWithLinks`): GitHub's API takes no attachments. The harness does it, reading the files; called on this server alone it says so |
| `reply_review_comment` | a reply in a review thread, by the thread's first comment id |
| `checks_status` | for a pull request (`number`) or a `ref` (default: the default branch): the latest Actions run of each workflow, the failed jobs (with the failed step and the id for `job_log`), other apps' check runs, and a `state` (`failed`, `running`, `succeeded`, `none`) |
| `job_log` | the last `tail_kb` KB (default 32, max 512) of an Actions job's log, with timestamps, ANSI codes and group markers removed |
| `get_issue` | an issue with its description and the last 20 comments |
| `create_issue` | `title`, `description`, `labels`, `assignees` by login |
| `comment_issue` | a comment on an issue |
| `current_user` | the bot's own id, login and name |

## Events

Every event has `source: 'integration:github'`. The actor is `{ system: 'github', id: <login> }` of whoever caused it.
The text is a short line for the model, e.g. `GitHub acme/widgets#12: workflow "CI" run 3002 failed`. Event types match
the GitLab integration's where the meaning is the same, so triggers, subscriptions and the router's rules carry over.

| Webhook (`X-GitHub-Event`) | Event types | Subject |
|----------------------------|-------------|---------|
| `pull_request` | `pull_request.opened` (also reopened), `.updated` (edits, new commits, labels, assignees, review requests, draft changes), `.merged`, `.closed` | `github:<owner/repo>#<number>` |
| `pull_request_review` | `pull_request.approved`; a review with changes requested or a body is `comment.created` (an empty "commented" review is dropped: its line comments arrive on their own) | the pull request's |
| `pull_request_review_comment` | `comment.created` with `thread` (the comment to `reply_review_comment` to), `path` and `line` | the pull request's |
| `issue_comment` | `comment.created`, `on: 'pull_request'` or `'issue'` | the pull request's or the issue's |
| `issues` | `issue.opened` (also reopened), `.updated`, `.closed` (pull requests are skipped: they come as `pull_request`) | `github:<owner/repo>#<number>` |
| `push` | `push` (tag pushes are ignored) | `github:<owner/repo>@<branch>` |
| `workflow_run` | `pipeline.running` (in progress), `.succeeded`, `.failed` (also timed out), `.canceled`; requested and skipped runs are ignored | the pull request's when the run lists one of this repository, otherwise `github:<owner/repo>@<branch>` |
| `workflow_job` | `job.failed` (other conclusions are ignored) | `github:<owner/repo>@<branch>` |
| `check_run` | `job.failed` for other apps' failed checks (Actions' own arrive as `workflow_job`) | the pull request's, or the branch's |

Pull requests and issues share one number space on GitHub, so both are `owner/repo#<n>`. The payload holds the
relevant fields only, always with `actor` and `repo`: number, title, url, branches, head sha, labels, assignees,
reviewers, comment body and ids, run, job and check ids, failed step, commits. Never the raw body or anyone's email.

- **Verification.** GitHub signs each delivery with the webhook's secret: `X-Hub-Signature-256: sha256=<HMAC-SHA256 of
  the body>`. It is compared in constant time. A wrong or missing signature gets `401` and no events.
- **Dedupe key.** `github:<event>:<X-GitHub-Delivery>`, which stays the same when a delivery is redelivered. Workflow
  runs instead get one key per run, attempt and state (`github:pipeline:<repo>:<run id>:<attempt>:<type>`), so a run
  wakes a session once per state.
- Other methods get `405`, invalid JSON `400`. `ping` and events it doesn't route get `200` with no events.

## Setup on GitHub

**Use the guided setup on the employee's page** (`/employees/<id>` → Integrations → GitHub). It checks the token, adds
the employee's SSH key to the account ("Add it for me"), lists the repositories the account can reach with a warning
for admin access or an unprotected default branch, adds them as harness projects, and shows the webhooks the harness
registered (`packages/server/src/setup/github.ts`). The steps below are the manual fallback.

Each employee has **its own GitHub identity**: a machine user with its own token and SSH key, so its branches, pull
requests and comments show who did them, and its access can be limited and revoked on its own.

1. **A machine user per employee, with the Write role.** Create a GitHub account for the employee (for example
   `widgets-bot`, with a name that says it's an AI; GitHub allows machine users for automation) and add it to the
   repositories (or an organization team) with the **Write** role: enough to push branches and open pull requests.
2. **Its token.** A fine-grained personal access token for that account, for the repositories it works on, with
   *Contents: read and write*, *Pull requests: read and write*, *Issues: read and write*, *Actions: read*, *Checks:
   read*, *Commit statuses: read* and *Metadata: read*. A classic token with the `repo` and `read:org` scopes works too.
   It doesn't need to push over HTTPS: the harness pushes over SSH. Set an expiry and rotate it.
3. **Its SSH key.** The harness generates an ed25519 keypair per employee and shows the public key on the employee's
   page. "Add it for me" adds it to the account (`POST /user/keys`, which needs the classic `write:public_key` scope;
   with a fine-grained token, add it by hand under *Settings → SSH and GPG keys*).
4. **Protect the default branch.** A branch protection rule or ruleset on `main` (and release branches) that requires a
   pull request with at least one approval, blocks force pushes, and doesn't list the machine users as bypass actors.
   The harness also refuses to push to protected branches, but GitHub must enforce it too.
5. **Secrets** in the harness ([secrets](../../docs/spec.md#secrets)), under *Settings → Secrets* or through the API:
   - `GITHUB_TOKEN`, **scoped to the employee**: its token from step 2.
   - `GITHUB_HOOKS_TOKEN`, **global**, recommended: a token used only to register webhooks, of an account with admin on
     the repositories (a fine-grained token with *Webhooks: read and write*, or a classic one with `admin:repo_hook`).
     With it, the machine users stay at Write. Without it, each employee's own token registers its hooks, and its
     account then needs admin on the repositories.
   - `GITHUB_BASE_URL` (optional): for GitHub Enterprise Server. The server's `GITHUB_BASE_URL` environment variable
     sets it for the deployment; a secret of that name overrides it.

   GitHub is enabled for an employee when its `GITHUB_TOKEN` resolves (a global one is the fallback). Until then its
   `mcp.github.*` tools answer "GitHub isn't set up for this employee: set the GITHUB_TOKEN secret".
6. **`PUBLIC_URL`** on the server: the address GitHub can reach the harness at, e.g. `https://mp.example.com`.
7. **Link the repositories to projects.** Each project's `repositories` lists its repository URLs (https or SSH), and the
   employee is linked to the project, or one of its sessions `works_on` it.
8. **Handles**: give each person's contact a handle `{ system: 'github', id: '<login>' }`, or let the server look the
   actor up (`resolveUser`) as for GitLab.

### Webhooks

Once steps 5 to 7 are done, the webhooks appear by themselves. For each GitHub repository the employee works on, the
harness registers a repository hook at `https://<harness>/webhooks/github/<employee id>` with the `HOOK_EVENTS`, JSON
content and SSL verification on. Its secret is the employee's `GITHUB_WEBHOOK_SECRET`, generated and stored when it's
missing. It runs at start, when one of these secrets changes, when a repository is linked or the employee joins a
project, and every 6 hours. It repairs drift, never creates duplicates, and removes the hook of a repository that is no
longer linked. The usual error is a 404 ("GitHub answers 404 when the token can't manage the repository's hooks"):
set `GITHUB_HOOKS_TOKEN`, or give the account admin.

### Manual webhooks (fallback)

In the repository's (or the organization's) *Settings → Webhooks → Add webhook*: payload URL
`https://<harness>/webhooks/github/<employee id or handle>` (or `https://<harness>/webhooks/github` with a global
`GITHUB_WEBHOOK_SECRET`, for events that belong to no employee in particular), content type `application/json`, the
secret equal to that URL's `GITHUB_WEBHOOK_SECRET`, SSL verification on, and the events *Pushes*, *Pull requests*,
*Pull request reviews*, *Pull request review comments*, *Issue comments*, *Issues*, *Workflow runs*, *Workflow jobs*
and *Check runs*.

## Recommended triggers and subscriptions

As for GitLab: a trigger routes issues assigned to the employee to its intake context, and a session that pushes its
branch (`git.push`) is subscribed to `github:<owner/repo>@<branch>`, and after `mcp.github.create_pull_request` to the
pull request (`github:<owner/repo>#<number>`, read from the result's `web_url`), so Actions results, failed jobs and
review comments go straight to it. The subscription ends when the pull request is merged or closed.

```json
{
  "name": "GitHub issues for widgets-bot",
  "employeeId": "emp_…",
  "match": {
    "source": "integration:github",
    "type": "issue.*",
    "filter": { "payload.assignees": "widgets-bot", "payload.state": "open" }
  },
  "target": { "type": "session", "sessionId": "ses_… (the intake context)" }
}
```

## Tests

`npx vitest run packages/integration-github` runs everything against a local fake of the GitHub API
(`test/fake-github.ts`, a `node:http` server on port 0 with GitHub's payload shapes, `Link` pagination, GraphQL and
errors). Every tool goes through a real MCP client over `InMemoryTransport`. Webhook tests cover signatures, dedupe and
every event mapping; client tests cover retries (429, 5xx, secondary rate limits, network), token redaction, field
errors and the merge guard; hook tests cover create, idempotence, secret resets, drift repair, duplicates and repository
URL parsing; the tools list is checked to have no merge, webhook or admin tool.

`MP_LIVE_GITHUB=1` with `GITHUB_TOKEN` (and optionally `GITHUB_BASE_URL`) runs one harmless read (`GET /user`) against a
real GitHub (`test/live.test.ts`). It's skipped by default.
