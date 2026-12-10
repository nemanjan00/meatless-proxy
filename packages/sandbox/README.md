# @mp/sandbox

Code execution for employees (L3): stateful Python and Node kernels, one per session and language, in a
sandbox container per employee, with the employee's files at hand. Behind `code.run` and `code.reset`
(`@mp/stdlib`).

## API

- `createSandbox({ runtime, files, image, clock?, logger?, filesVolume?, user?, limits?, egress?, idleMs?, reapIntervalMs?,
  maxOutputChars?, maxFileBytes?, nameFor?, namePrefix? })` returns a `Sandbox`:
  - `run({ employeeId, sessionId, language: 'python' | 'node', code, timeoutMs?, fresh?, signal?, actor? })` →
    `{ stdout, stderr, result?, error?, files_changed, duration_ms, state_lost?, notes? }`. Each change is
    `{ path, sandboxPath, change, size?, note? }`: `path` as the fs tools and chat attachments take it (`/chart.png`,
    `/shared/<owner>/…`), `sandboxPath` as code sees it (`/work/files/chart.png`).
  - `reset(sessionId, language?)`, `endSession(sessionId)`, `hasSession(sessionId)`, `reapIdle()`, `close()`, `mode()`.
- `Kernel` (one interpreter over `ContainerRuntime.spawn`), `kernelCommand`, `LANGUAGES`.
- `mountWorkspace` / `copyWorkspace`: the two ways files get into the sandbox, behind the `Workspace` interface.
- `PYTHON_DRIVER`, `NODE_DRIVER`, `MANIFEST_SCRIPT`, `FRAME_MARK`: the programs run inside the container.
- `sandboxName(base, employeeId, prefix = 'mp-')` (`<base>-sandbox`, cut with a hash so that the runtime's prefix plus
  the name stay within 48 characters), `truncate(text, max, total?)`, `LABEL_SANDBOX`, `LABEL_MOUNTS`, the defaults.
- `SandboxNetwork`: `string[]` (hosts through the egress proxy; empty: none) or `{ direct: string }` (the employee's
  direct network, `EnvSpec.direct`).
- Code mode: `RunRequest.tools` (`CellTools`: `bindings`, `call(name, args, signal)` → `ToolReply`), `ToolBinding`,
  `NODE_TOOLS` (the source that builds Node's `tools` object, shared by the driver and the fake kernels).
- `fakeSandboxRuntime({ storage?, features?, ... })`: a `fakeRuntime` whose kernels speak the protocol and run cells as
  JavaScript in the test process, with `print`, `write`, `read`, `remove`, `sleep`, `hang`, `die`, `raw` and `rawErr`
  helpers, and in code mode `tools`, `callTool(name, args)`, `toolToken()` and `rawFrame(obj)`. For tests only.

## How it works

- **Container.** One per employee, `<prefix><name>-sandbox` (`nameFor`, e.g. the employee's handle; `namePrefix` is the
  runtime's, `mp-` by default), from `image`: user
  `1000:1000` by default, read-only root, a fresh volume at `/work` and a tmpfs at `/tmp`, CPU, memory and pids limits, no
  environment variables (no secrets), no host paths. No network unless `egress` (a list, or a function of the employee:
  the server gives its network setting, else `DEFAULT_EGRESS`) names hosts, which then go through the runtime's
  allowlisting egress proxy, or returns `{ direct: '<handle>-direct' }`: the container then joins the employee's direct
  network (unrestricted, not logged) with the rest of the hardening unchanged. A changed network (hosts, or to or from
  direct) recreates the container at its next idle run. Labelled `mp.sandbox=<employeeId>` and with the signature of its file mounts. A
  container that stopped is recreated on the next run; ones left by an earlier process are removed first (their kernels
  and copied files are unknown).
- **Kernels.** A driver (`python3 -u -c PYTHON_DRIVER` or `node --expose-internals -e NODE_DRIVER`) reads one JSON
  request per line on stdin and answers with a frame on stdout, `\x1e<token>{json}\n`. Python cells run in one globals dict
  (the last expression's `repr` is the result, top-level `await` works, tracebacks show the cell's lines); Node cells run
  in one `vm` context (the completion value is the result; top-level `await` goes through Node's own REPL transform, so
  `const` and `let` persist). `print` and `console.log` are captured and capped in the driver; what subprocesses write to
  the descriptors arrives as raw output around the frames. Cells of one session run one at a time.
- **Code mode.** With `tools`, a request carries `tools: { token, hash, list? }`: a fresh random token for this cell
  and the bindings (sent again only when their hash changed). The driver defines `tools` (Python: namespaces of
  functions with keyword-only signatures and docstrings, `tools.ToolError`; Node: objects of async functions), plus
  `tools.search`, `tools.list`, `tools.describe`, `tools.help`. A call writes a frame `{ call, cell, token, tool, args }`
  and waits for one line on stdin, `{ reply, ok, value | error }`. The kernel honours only the running cell's token and
  answers anything else with an error; calls are handled one at a time and aborted when the cell ends. The driver
  clears the token when the cell ends: Node runs each cell in its own `AsyncLocalStorage` scope, so a timer left
  behind keeps its expired token; Python refuses threads that existed before the cell started. No network is needed
  and nothing secret crosses: the harness runs the tool and sends back its redacted output.
- **Timeouts** (default 30 s, clamped to 1 s .. 5 min) and aborts kill the kernel (and its process group); the result says
  the state is lost. A kernel that dies (e.g. out of memory, exit 137) is reported the same way and restarted on the next
  run. `fresh` runs in a throwaway kernel. Idle kernels, then idle containers, are stopped after `idleMs` (15 min); a
  session that ends (`done`, `abandoned`) loses its kernels.
- **Files: mount mode** (`filesVolume` set, storage with `localPath`, runtime `features().volumeSubpath`). The files volume
  holds `FileStorage`'s root, so the container mounts `<volume>/<employeeId>` at `/work/files` and each live grant's path
  at `/work/shared/<owner>/<path>` (read-only, or read-write for a write grant). Nothing is copied. `files_changed` comes
  from a before-and-after walk (size and modification time) of the employee's files and the write-shared paths. When the
  grants change, the container is recreated at the next run once no other cell is running in it, with a note.
- **Files: copy mode** (the fallback). Before a cell, files whose modification time changed since the last sync are copied
  into `/work/files` (owned by the sandbox user) and files deleted since are removed; after it, a manifest of `/work/files`
  (before and after) shows what the cell created, changed and deleted, which is written back to storage (deleting only
  what nobody changed meanwhile). Files over `maxFileBytes` (25 MB) are skipped with a note. Shares are root-owned,
  read-only copies under `/work/shared`, rebuilt when a grant or a shared file changes.
- **The skill tree** (`files.skillsOwner` set, see `@mp/skills` "The skill tree"): at `/skills`, read-only. Mount mode adds
  a read-only volume mount of `<volume>/skills`; copy mode copies the tree in root-owned and read-only (`0444`), again only
  when its signature (paths, sizes, modification times) changed. A cell never runs a skill's scripts.
- Every change is published through `files.notifyChanged` (`file.changed`), with the session as the actor.

## Tests

`test/code-mode-drivers.test.ts` runs the real Python and Node drivers on this machine (skipped without `python3`;
the pandas join also needs pandas): calls with signatures and docs, errors as `ToolError`, threads and timers of an
earlier cell refused, forged tokens refused, kernels without tools unchanged. `test/sandbox.test.ts` with `fakeSandboxRuntime`: state across cells, the container spec, egress, node, timeouts, dead
kernels, fresh kernels, concurrent cells of one session, isolation between sessions and employees, truncation, raw output,
idle reaping, reset and session ends, dead and leftover containers, validation; copy mode (sync both ways, incremental
copies, deletes on both sides, read-only shares, size limits, a file changed meanwhile, the skill tree copied read-only and refreshed) and mount mode (the skill tree's read-only mount, the mounts, direct
writes, write and read-only shares, recreation when grants change, waiting for busy sessions). The real image is tested in
`packages/server/test/sandbox-docker.test.ts` (`MP_DOCKER_TEST=1`), code mode included (a pandas join of a tool's rows
into a file, and a Node cell).

## Replacing it

Another `Sandbox` (Firecracker, a remote kernel service) with the same `run`/`reset` contract; the stdlib tools only use
the interface. A new file transport is another `Workspace`.
