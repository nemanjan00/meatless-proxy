import { ConflictError, NotFoundError, ValidationError, newId, systemClock, type Clock } from '@mp/core'
import {
  ExecAbortedError,
  TIMEOUT_EXIT_CODE,
  DESKTOP_PORTS,
  type ContainerProcesses,
  type ContainerRuntime,
  type ContainerStats,
  type EnvInfo,
  type EnvStats,
  type EnvSpec,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type ImageInfo,
  type PreviewTarget,
  type Process,
  type RuntimeFeatures,
  type SpawnOptions,
  type TerminalOptions,
  type TerminalProcess,
  invalidDesktop,
  invalidTerminalSize,
  invalidEntryPath,
  invalidExpose,
  invalidNetworkSpec,
  invalidPersistentVolumes,
  invalidVolumeMounts,
} from './types.ts'
import { checkEgress, invalidEgressEntries, type EgressLogEntry } from './egress.ts'

/** What a scripted command answers. */
export interface FakeResponse {
  exitCode?: number
  stdout?: string
  stderr?: string
  /** Streamed through `onOutput` in this order. Defaults to `stdout` then `stderr`. */
  chunks?: { stream: 'stdout' | 'stderr'; text: string }[]
  /** How long the command "runs" (real milliseconds). A command longer than `timeoutMs` times out. */
  delayMs?: number
  /** Never finishes on its own: ends only by timeout or abort. */
  hang?: boolean
  /** Throw this instead of returning a result. */
  error?: Error
}

export interface FakeExecCall {
  envId: string
  cmd: string[]
  env?: Record<string, string>
  workdir?: string
  user?: string
  timeoutMs?: number
  at: string
}

export type FakeResponder = FakeResponse | ((call: FakeExecCall, env: FakeEnv) => FakeResponse | Promise<FakeResponse>)

/** Matches against the command joined with spaces, or a predicate on the argv. */
export type FakeMatcher = RegExp | string | ((cmd: string[]) => boolean)

/** A file or directory in a fake environment's filesystem. */
export interface FakeFile {
  type: 'file' | 'dir'
  content: Uint8Array
  mode: number
  uid: number
  gid: number
  mtimeMs: number
}

export interface FakeEnv {
  info: EnvInfo
  spec: EnvSpec
  logs: string[]
  /** Decisions made through `egressAllowed`, as the proxy would log them. */
  egress: EgressLogEntry[]
  /** The main container's filesystem as `copyIn`/`copyOut` and `writeFile` see it, by absolute path. */
  files: Map<string, FakeFile>
}

export interface FakeSpawnCall {
  envId: string
  cmd: string[]
  env?: Record<string, string>
  workdir?: string
  at: string
}

/** A terminal started with `terminal`: its size, and every resize since. */
export interface FakeTerminalCall extends FakeSpawnCall {
  cols: number
  rows: number
  resizes: { cols: number; rows: number }[]
}

/** What a spawn handler drives: the fake process's side of stdin, stdout, stderr and its exit. */
export interface FakeProcessHost {
  call: FakeSpawnCall
  /** The live environment (its `files` can be changed, as a real process would). */
  env: FakeEnv
  stdout(text: string): void
  stderr(text: string): void
  /** Ends the process with an exit code (default 0). Ignored once ended. */
  exit(code?: number | null): void
  /** Called with each chunk written to stdin, as text. */
  onInput(cb: (text: string) => void): void
  /** Called when stdin is closed. */
  onEnd(cb: () => void): void
  /** Called when the process is killed, before it ends. */
  onKill(cb: () => void): void
  readonly ended: boolean
}

/**
 * Plays a spawned process. Without a matching handler, `cat` echoes its stdin and anything else
 * waits for stdin to close; both then exit 0.
 */
export type FakeSpawnHandler = (host: FakeProcessHost) => void

export interface FakeRuntimeOptions {
  clock?: Clock
  /** Answer for commands no rule matches. Default: exit 0, no output. */
  defaultResponse?: FakeResponder
  /**
   * Where `previewTarget` points for an exposed port. Default `127.0.0.1:<port>`, so a test can serve
   * the "environment" with a local server. `servePreview` overrides it per environment and port.
   */
  previewTarget?: (env: FakeEnv, port: number) => PreviewTarget
  /** What `features()` reports. Default: everything supported. */
  features?: RuntimeFeatures
}

export interface FakeRuntime extends ContainerRuntime {
  /** Scripts the answer for matching commands. Later rules win over earlier ones. */
  on(match: FakeMatcher, response: FakeResponder): FakeRuntime
  /** Every exec call, in order. */
  readonly calls: FakeExecCall[]
  /** Live (not destroyed) environments, with the spec they were created from. */
  envs(): FakeEnv[]
  /** Every spec passed to `createEnv`, including failed and destroyed ones. */
  readonly created: EnvSpec[]
  /** Adds text to an environment's logs. */
  appendLog(envId: string, text: string): void
  /** Marks an environment stopped (exec then fails with `ConflictError`). */
  stop(envId: string): void
  /** Makes the next `createEnv` fail with this error. */
  failNextCreate(err: Error): void
  /**
   * Whether a container of the environment could reach `host:port`, as the real runtime would decide
   * it: through the egress allowlist when `egress` is set, anything with `allowInternet` or `direct` (not
   * logged), else nothing.
   * Decisions for proxied environments are added to `egressLog`.
   */
  egressAllowed(envId: string, host: string, port: number): boolean
  egressLog(envId: string): Promise<EgressLogEntry[]>
  previewTarget(envId: string, port: number): Promise<PreviewTarget>
  /** Points an exposed port of an environment at `target`, e.g. a local test server on port 0. */
  servePreview(envId: string, port: number, target: PreviewTarget): void
  spawn(envId: string, cmd: string[], opts?: SpawnOptions): Promise<Process>
  copyIn(envId: string, dir: string, entries: FileEntry[]): Promise<void>
  copyOut(envId: string, path: string): Promise<FileEntry[]>
  features(): Promise<RuntimeFeatures>
  /** Scripts spawned processes. Later handlers win over earlier ones. */
  onSpawn(match: FakeMatcher, handler: FakeSpawnHandler): FakeRuntime
  /** Every spawn call, in order. */
  readonly spawns: FakeSpawnCall[]
  /** Processes that haven't ended yet. */
  running(): number
  /**
   * A pseudo-terminal process: played by the spawn handlers like `spawn` (it shows up in `spawns` too),
   * with its output merged. Without a matching handler, it echoes its input and exits on `exit\n`.
   */
  terminal(envId: string, cmd: string[], opts?: TerminalOptions): Promise<TerminalProcess>
  /** Every terminal started, in order, with its resizes. */
  readonly terminals: FakeTerminalCall[]
  /** Starts a stopped environment again: running, with a new `startedAt`. */
  startEnv(envId: string): Promise<EnvInfo>
  /** Writes a file into an environment's filesystem (creating parent directories), as a process in it would. */
  writeFile(envId: string, path: string, content: string | Uint8Array, opts?: Partial<Omit<FakeFile, 'type' | 'content'>>): void
  /** A file's content as text, or null when there is none. */
  readFile(envId: string, path: string): string | null
  /** Removes a file or a directory tree from an environment's filesystem. */
  removeFile(envId: string, path: string): void
  screenshot(envId: string): Promise<Uint8Array>
  stats(envId: string): Promise<EnvStats>
  processes(envId: string): Promise<ContainerProcesses[]>
  /** What `screenshot` returns for an environment (default: a 1x1 PNG). */
  setScreenshot(envId: string, png: Uint8Array | Error): void
  /** Overrides metrics of one container (`main`, a service, `desktop`) in the next `stats` samples. */
  setStats(envId: string, name: string, stats: Partial<Omit<ContainerStats, 'name' | 'role'>>): void
  inspectImage(ref: string): Promise<ImageInfo | null>
  /** Sets what `inspectImage` reports for an image (by reference or ID), or `null` for no such image. */
  setImage(ref: string, info: Partial<Omit<ImageInfo, 'ref'>> | null): void
  removeVolume(name: string): Promise<void>
  /** The persistent volumes that exist (`EnvSpec.persistentVolumes`), by name. */
  volumes(): string[]
  /** How many times `inspectImage` was called. */
  readonly imageInspections: number
}

/** The fake's made-up, stable image ID for a reference. */
export function fakeImageId(ref: string): string {
  let h = 0x811c9dc5
  for (const ch of ref) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0
  return `sha256:${h.toString(16).padStart(8, '0').repeat(8)}`
}

/** A valid 1x1 PNG, what a fake desktop's screenshot shows. */
export const FAKE_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
  (c) => c.charCodeAt(0),
)

const matches = (m: FakeMatcher, cmd: string[]) =>
  typeof m === 'function' ? m(cmd) : typeof m === 'string' ? cmd.join(' ').includes(m) : m.test(cmd.join(' '))

/** An in-memory `ContainerRuntime` for tests: tracks environments and records and scripts exec calls. */
export function fakeRuntime(opts: FakeRuntimeOptions = {}): FakeRuntime {
  const clock = opts.clock ?? systemClock
  const envs = new Map<string, FakeEnv>()
  const rules: { match: FakeMatcher; response: FakeResponder }[] = []
  const calls: FakeExecCall[] = []
  const created: EnvSpec[] = []
  let nextCreateError: Error | null = null
  const previewTargets = new Map<string, PreviewTarget>()
  const spawnRules: { match: FakeMatcher; handler: FakeSpawnHandler }[] = []
  const spawns: FakeSpawnCall[] = []
  const terminals: FakeTerminalCall[] = []
  const screenshots = new Map<string, Uint8Array | Error>()
  const statOverrides = new Map<string, Partial<ContainerStats>>()
  const images = new Map<string, Partial<Omit<ImageInfo, 'ref'>> | null>()
  /** Persistent volumes: their files, relative to the volume's root. */
  const volumes = new Map<string, Map<string, FakeFile>>()
  /** Keeps what a persistent volume's mount holds in the volume, as Docker's named volume would. */
  const saveVolumes = (env: FakeEnv) => {
    for (const v of env.spec.persistentVolumes ?? []) {
      const kept = new Map<string, FakeFile>()
      const root = v.containerPath.replace(/\/+$/, '')
      for (const [p, f] of env.files) if (p.startsWith(`${root}/`)) kept.set(p.slice(root.length), { ...f })
      volumes.set(v.name, kept)
    }
  }
  let imageInspections = 0
  let live_ = 0
  let lastMtime = 0
  /** Distinct, increasing modification times, even when the clock stands still. */
  const mtime = () => {
    lastMtime = Math.max(clock.now(), lastMtime + 1)
    return lastMtime
  }

  const live = (envId: string) => {
    const env = envs.get(envId)
    if (!env) throw new NotFoundError('environment', envId)
    return env
  }
  const copy = (info: EnvInfo): EnvInfo => ({
    ...info,
    labels: { ...info.labels },
    ...(info.built ? { built: { ...info.built } } : {}),
    ...(info.limits ? { limits: { ...info.limits } } : {}),
  })

  const runtime: FakeRuntime = {
    calls,
    created,

    async createEnv(spec) {
      created.push(structuredClone(spec))
      if (nextCreateError) {
        const err = nextCreateError
        nextCreateError = null
        throw err
      }
      if (!spec.name) throw new ValidationError('environment needs a name')
      if (!spec.image && !spec.build) throw new ValidationError('environment needs an image or a build')
      const badNetwork = invalidNetworkSpec(spec)
      if (badNetwork.length) throw new ValidationError(badNetwork[0]!, badNetwork.length > 1 ? badNetwork : undefined)
      if (spec.egress) {
        const bad = invalidEgressEntries(spec.egress.allow ?? [])
        if (!Array.isArray(spec.egress.allow) || bad.length)
          throw new ValidationError('invalid egress allowlist', bad.length ? bad : undefined)
      }
      const badExpose = invalidExpose(spec.expose)
      if (badExpose.length) throw new ValidationError('invalid expose list', badExpose)
      const badDesktop = invalidDesktop(spec.desktop, spec.expose)
      if (badDesktop.length) throw new ValidationError('invalid desktop', badDesktop)
      const badVolumes = invalidPersistentVolumes(spec.persistentVolumes)
      if (badVolumes.length) throw new ValidationError('invalid persistent volumes', badVolumes)
      const badMounts = invalidVolumeMounts(spec.volumeMounts)
      if (badMounts.length) throw new ValidationError('invalid volume mounts', badMounts)
      if (spec.volumeMounts?.some((m) => m.subpath) && !(opts.features?.volumeSubpath ?? true))
        throw new ValidationError('volume subpaths are not supported by this runtime')
      if ([...envs.values()].some((e) => e.info.name === spec.name))
        throw new ConflictError(`environment ${spec.name} already exists`)
      if (spec.joinEnv !== undefined) {
        if (!(opts.features?.joinEnv ?? true))
          throw new ValidationError('joining an environment is not supported by this runtime')
        // Like Docker: the network to join must be there (and running) now.
        const target = envs.get(spec.joinEnv)
        if (!target) throw new NotFoundError('environment', spec.joinEnv)
        if (target.info.status !== 'running') throw new ConflictError(`environment ${spec.joinEnv} is not running`)
      }
      const info: EnvInfo = {
        id: newId('env', clock.now()),
        name: spec.name,
        status: 'running',
        labels: { ...spec.labels, 'mp.env': spec.name, 'mp.managed': 'true' },
        createdAt: clock.iso(),
        ...(spec.desktop ? { desktop: true } : {}),
      }
      // Like Docker: a built image is tagged `build/<name>:latest`, and the container knows its image.
      const image = spec.image ?? `build/${spec.name}:latest`.toLowerCase()
      info.image = image
      info.imageId = images.get(image)?.id ?? fakeImageId(image)
      if (spec.build) info.built = {}
      info.startedAt = info.createdAt
      const l = spec.limits
      if (l && (l.cpus || l.memoryMb || l.pids))
        info.limits = {
          ...(l.cpus ? { cpus: l.cpus } : {}),
          ...(l.memoryMb ? { memoryBytes: l.memoryMb * 1024 * 1024 } : {}),
          ...(l.pids ? { pids: l.pids } : {}),
        }
      const files = new Map<string, FakeFile>()
      for (const p of ['/', ...(spec.volumes ?? []), ...Object.keys(spec.tmpfs ?? {})]) mkdirs(files, p, 0)
      for (const v of spec.persistentVolumes ?? []) {
        mkdirs(files, v.containerPath, 0)
        const root = v.containerPath.replace(/\/+$/, '')
        // Another environment mounting it now shares it: what it wrote so far is there.
        for (const e of envs.values()) if ((e.spec.persistentVolumes ?? []).some((x) => x.name === v.name)) saveVolumes(e)
        if (!volumes.has(v.name)) volumes.set(v.name, new Map())
        for (const [p, f] of volumes.get(v.name)!) files.set(`${root}${p}`, { ...f })
      }
      envs.set(info.id, { info, spec: structuredClone(spec), logs: [], egress: [], files })
      return copy(info)
    },

    async getEnv(id) {
      const env = envs.get(id)
      return env ? copy(env.info) : null
    },

    async listEnvs(labels) {
      return [...envs.values()]
        .filter((e) => Object.entries(labels ?? {}).every(([k, v]) => e.info.labels[k] === v))
        .map((e) => copy(e.info))
    },

    async exec(envId, cmd, o: ExecOptions = {}) {
      const env = live(envId)
      if (env.info.status !== 'running') throw new ConflictError(`environment ${envId} is not running`)
      if (!cmd.length) throw new ValidationError('exec needs a command')
      if (o.signal?.aborted) throw new ExecAbortedError()
      const call: FakeExecCall = {
        envId,
        cmd: [...cmd],
        ...(o.env ? { env: { ...o.env } } : {}),
        ...(o.workdir ? { workdir: o.workdir } : {}),
        ...(o.user ? { user: o.user } : {}),
        ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        at: clock.iso(),
      }
      calls.push(call)
      const rule = [...rules].reverse().find((r) => matches(r.match, cmd))
      const responder = rule?.response ?? opts.defaultResponse ?? {}
      const res = typeof responder === 'function' ? await responder(call, env) : responder
      if (res.error) throw res.error

      const delay = res.hang ? Number.POSITIVE_INFINITY : (res.delayMs ?? 0)
      const timeout = o.timeoutMs ?? Number.POSITIVE_INFINITY
      const timedOut = delay >= timeout && timeout !== Number.POSITIVE_INFINITY
      const wait = Math.min(delay, timeout)
      if (wait === Number.POSITIVE_INFINITY && !o.signal)
        throw new ValidationError('a hanging fake command needs a timeout or a signal')

      // Output streams before the command ends; a timed-out command only got to stream what it had.
      const chunks = res.chunks ?? [
        ...(res.stdout ? [{ stream: 'stdout' as const, text: res.stdout }] : []),
        ...(res.stderr ? [{ stream: 'stderr' as const, text: res.stderr }] : []),
      ]
      const streamed = timedOut && res.hang ? [] : chunks
      for (const c of streamed) o.onOutput?.({ ...c })

      if (wait > 0) await waitFor(wait, o.signal)
      else if (o.signal?.aborted) throw new ExecAbortedError()

      const collect = (s: 'stdout' | 'stderr') =>
        streamed
          .filter((c) => c.stream === s)
          .map((c) => c.text)
          .join('')
      const result: ExecResult = {
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : (res.exitCode ?? 0),
        stdout: collect('stdout'),
        stderr: collect('stderr'),
        timedOut,
        durationMs: Number.isFinite(wait) ? wait : 0,
      }
      return result
    },

    async logs(envId, o = {}) {
      const env = live(envId)
      const lines = env.logs.join('').split('\n')
      if (lines.at(-1) === '') lines.pop()
      const kept = o.tail === undefined ? lines : o.tail <= 0 ? [] : lines.slice(-o.tail)
      return kept.length ? kept.join('\n') + '\n' : ''
    },

    async destroyEnv(envId) {
      const gone = envs.get(envId)
      if (gone) saveVolumes(gone)
      envs.delete(envId)
      // Containers that joined its network go with it.
      for (const e of [...envs.values()]) if (e.spec.joinEnv === envId) await runtime.destroyEnv(e.info.id)
      screenshots.delete(envId)
      for (const k of [...statOverrides.keys()]) if (k.startsWith(`${envId}:`)) statOverrides.delete(k)
      for (const k of [...previewTargets.keys()]) if (k.startsWith(`${envId}:`)) previewTargets.delete(k)
    },

    async previewTarget(envId, port) {
      const env = live(envId)
      if (!exposedPorts(env.spec).includes(port)) throw new NotFoundError('exposed port', `${envId}:${port}`)
      const set = previewTargets.get(`${envId}:${port}`)
      if (set) return { ...set }
      return opts.previewTarget ? opts.previewTarget(env, port) : { host: '127.0.0.1', port }
    },

    async removeVolume(name) {
      for (const e of envs.values())
        if ((e.spec.persistentVolumes ?? []).some((v) => v.name === name))
          throw new ConflictError(`volume ${name} is in use by ${e.info.id}`)
      volumes.delete(name)
    },

    volumes() {
      for (const e of envs.values()) saveVolumes(e)
      return [...volumes.keys()].sort()
    },

    servePreview(envId, port, target) {
      const env = live(envId)
      if (!exposedPorts(env.spec).includes(port)) throw new NotFoundError('exposed port', `${envId}:${port}`)
      previewTargets.set(`${envId}:${port}`, { ...target })
    },

    on(match, response) {
      rules.push({ match, response })
      return runtime
    },

    spawns,

    async spawn(envId, cmd, o: SpawnOptions = {}) {
      const env = live(envId)
      if (env.info.status !== 'running') throw new ConflictError(`environment ${envId} is not running`)
      if (!cmd.length) throw new ValidationError('spawn needs a command')
      const call: FakeSpawnCall = {
        envId,
        cmd: [...cmd],
        ...(o.env ? { env: { ...o.env } } : {}),
        ...(o.workdir ? { workdir: o.workdir } : {}),
        at: clock.iso(),
      }
      spawns.push(call)
      const inputs: ((t: string) => void)[] = []
      const ends: (() => void)[] = []
      const kills: (() => void)[] = []
      let ended = false
      let stdinOpen = true
      let resolveExit!: (v: { exitCode: number | null }) => void
      const exited = new Promise<{ exitCode: number | null }>((r) => {
        resolveExit = r
      })
      live_++
      const finish = (code: number | null) => {
        if (ended) return
        ended = true
        live_--
        resolveExit({ exitCode: code })
      }
      const host: FakeProcessHost = {
        call,
        env,
        stdout: (text) => {
          if (!ended && text) o.onOutput?.({ stream: 'stdout', text })
        },
        stderr: (text) => {
          if (!ended && text) o.onOutput?.({ stream: 'stderr', text })
        },
        exit: (code = 0) => finish(code),
        onInput: (cb) => inputs.push(cb),
        onEnd: (cb) => ends.push(cb),
        onKill: (cb) => kills.push(cb),
        get ended() {
          return ended
        },
      }
      const rule = [...spawnRules].reverse().find((r) => matches(r.match, cmd))
      if (rule) rule.handler(host)
      else {
        if (cmd[0] === 'cat') host.onInput((t) => host.stdout(t))
        host.onEnd(() => host.exit(0))
      }
      const proc: Process = {
        async write(data) {
          if (ended || !stdinOpen) throw new ConflictError('the process has ended')
          const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          // Delivered asynchronously, like a pipe.
          await Promise.resolve()
          for (const cb of inputs) cb(text)
        },
        end() {
          if (!stdinOpen) return
          stdinOpen = false
          queueMicrotask(() => {
            for (const cb of ends) cb()
          })
        },
        exited,
        async kill() {
          if (!ended) {
            for (const cb of kills) cb()
            finish(null)
          }
          await exited
        },
      }
      return proc
    },

    terminals,

    async terminal(envId, cmd, o: TerminalOptions = {}) {
      const cols = o.cols ?? 80
      const rows = o.rows ?? 24
      const bad = invalidTerminalSize(cols, rows)
      if (bad) throw new ValidationError(bad)
      const interactive = !spawnRules.some((r) => matches(r.match, cmd))
      const proc = await runtime.spawn(envId, cmd, {
        ...(o.env ? { env: o.env } : {}),
        ...(o.workdir ? { workdir: o.workdir } : {}),
        onOutput: (c) => o.onOutput?.(c.text),
      })
      const call: FakeTerminalCall = { ...spawns.at(-1)!, cols, rows, resizes: [] }
      terminals.push(call)
      let ended = false
      void proc.exited.then(() => {
        ended = true
      })
      // Like a shell on a TTY: what is typed comes back, and `exit` ends it.
      if (interactive) {
        let line = ''
        const write = proc.write
        proc.write = async (data) => {
          const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          o.onOutput?.(text)
          line += text
          if (/(^|\n|\r)exit(\r|\n)/.test(line)) {
            proc.end()
            return
          }
          line = line.slice(-64)
          return write(data)
        }
      }
      return Object.assign(proc, {
        async resize(c: number, r: number) {
          const badSize = invalidTerminalSize(c, r)
          if (badSize) throw new ValidationError(badSize)
          if (!ended) call.resizes.push({ cols: c, rows: r })
        },
      })
    },

    async startEnv(envId) {
      const env = live(envId)
      if (env.info.status !== 'running') {
        env.info.status = 'running'
        env.info.startedAt = new Date(Math.max(clock.now(), Date.parse(env.info.startedAt ?? '') + 1 || 0)).toISOString()
      }
      return copy(env.info)
    },

    onSpawn(match, handler) {
      spawnRules.push({ match, handler })
      return runtime
    },

    running: () => live_,

    async features() {
      return { volumeSubpath: true, desktop: true, joinEnv: true, ...opts.features }
    },

    async screenshot(envId) {
      const env = live(envId)
      if (!env.spec.desktop) throw new NotFoundError('desktop', envId)
      const shot = screenshots.get(envId) ?? FAKE_PNG
      if (shot instanceof Error) throw shot
      return new Uint8Array(shot)
    },

    setScreenshot(envId, png) {
      live(envId)
      screenshots.set(envId, png)
    },

    async stats(envId) {
      const env = live(envId)
      const names: [string, ContainerStats['role']][] = [
        ['main', 'main'],
        ...(env.spec.services ?? []).map((s): [string, ContainerStats['role']] => [s.name, 'service']),
        ...(env.spec.desktop ? [['desktop', 'desktop'] as [string, ContainerStats['role']]] : []),
      ]
      const running = env.info.status === 'running'
      return {
        envId,
        at: clock.iso(),
        containers: names.map(([name, role]) => ({
          name,
          role,
          state: running ? 'running' : 'exited',
          cpuPercent: running ? 1.5 : null,
          memoryBytes: running ? 64 * 1024 * 1024 : null,
          memoryLimitBytes: env.spec.limits?.memoryMb ? env.spec.limits.memoryMb * 1024 * 1024 : null,
          netRxBytes: running ? 1024 : null,
          netTxBytes: running ? 512 : null,
          pids: running ? 3 : null,
          startedAt: env.info.createdAt,
          ...statOverrides.get(`${envId}:${name}`),
        })),
      }
    },

    get imageInspections() {
      return imageInspections
    },

    async inspectImage(ref) {
      imageInspections++
      // Images of live environments exist; any other reference only when set. By reference or ID.
      const used = [...envs.values()].find((e) => e.info.image === ref || e.info.imageId === ref)
      const name = used?.info.image ?? ref
      const set = images.has(ref)
        ? images.get(ref)
        : images.has(name)
          ? images.get(name)
          : [...images.entries()].find(([k, v]) => v?.id === ref || fakeImageId(k) === ref)?.[1]
      if (set === null) return null
      if (!set && !used) return null
      return {
        ref,
        id: set?.id ?? used?.info.imageId ?? fakeImageId(ref),
        repoDigests: set?.repoDigests ?? (used?.info.built ? [] : [`${name.split(':')[0]}@${fakeImageId(name)}`]),
        repoTags: set?.repoTags ?? [name],
        sizeBytes: set?.sizeBytes ?? 512 * 1024 * 1024,
        createdAt: set?.createdAt ?? '2026-09-01T00:00:00.000Z',
        os: set?.os ?? 'linux',
        architecture: set?.architecture ?? 'amd64',
        labels: { ...set?.labels },
      }
    },

    setImage(ref, info) {
      images.set(ref, info === null ? null : { ...images.get(ref), ...info })
    },

    setStats(envId, name, stats) {
      live(envId)
      const key = `${envId}:${name}`
      statOverrides.set(key, { ...statOverrides.get(key), ...stats })
    },

    async processes(envId) {
      const env = live(envId)
      const titles = ['PID', 'USER', '%CPU', '%MEM', 'ELAPSED', 'COMMAND']
      return [
        {
          name: 'main',
          role: 'main',
          titles,
          processes: [['1', 'root', '0.0', '0.1', '01:00', env.spec.command?.join(' ') ?? 'sleep infinity']],
        },
        ...(env.spec.services ?? []).map((s) => ({
          name: s.name,
          role: 'service' as const,
          titles,
          processes: [['1', 'root', '0.0', '0.1', '01:00', s.image]],
        })),
      ]
    },

    async copyIn(envId, dir, entries) {
      const env = live(envId)
      if (!dir.startsWith('/')) throw new ValidationError(`dir must be absolute: ${dir}`)
      const base = dir.replace(/\/+$/, '') || '/'
      const d = env.files.get(base)
      if (d?.type !== 'dir') throw new NotFoundError('directory', dir)
      const bad = entries.map((e) => invalidEntryPath(e.path)).filter((x): x is string => !!x)
      if (bad.length) throw new ValidationError('invalid entries', bad)
      for (const e of entries) {
        const abs = `${base === '/' ? '' : base}/${e.path.replace(/\/+$/, '')}`
        mkdirs(env.files, parentOf(abs), 0)
        const existing = env.files.get(abs)
        if (e.type === 'dir') {
          env.files.set(abs, {
            type: 'dir',
            content: new Uint8Array(),
            mode: e.mode ?? existing?.mode ?? 0o755,
            uid: e.uid ?? existing?.uid ?? 0,
            gid: e.gid ?? existing?.gid ?? 0,
            mtimeMs: e.mtimeMs ?? mtime(),
          })
        } else {
          if (existing?.type === 'dir') removeTree(env.files, abs)
          env.files.set(abs, {
            type: 'file',
            content: new Uint8Array(e.content ?? new Uint8Array()),
            mode: e.mode ?? 0o644,
            uid: e.uid ?? 0,
            gid: e.gid ?? 0,
            mtimeMs: e.mtimeMs ?? mtime(),
          })
        }
      }
    },

    async copyOut(envId, path) {
      const env = live(envId)
      const abs = path.replace(/\/+$/, '') || '/'
      const top = env.files.get(abs)
      if (!top) return []
      const name = abs === '/' ? '' : abs.slice(abs.lastIndexOf('/') + 1)
      const entry = (rel: string, f: FakeFile): FileEntry => ({
        path: rel,
        type: f.type,
        ...(f.type === 'file' ? { content: new Uint8Array(f.content) } : {}),
        mode: f.mode,
        uid: f.uid,
        gid: f.gid,
        mtimeMs: f.mtimeMs,
      })
      if (top.type === 'file') return [entry(name, top)]
      const out: FileEntry[] = name ? [entry(name, top)] : []
      const prefix = abs === '/' ? '/' : `${abs}/`
      for (const [p, f] of [...env.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        if (p === abs || !p.startsWith(prefix)) continue
        out.push(entry(`${name ? `${name}/` : ''}${p.slice(prefix.length)}`, f))
      }
      return out
    },

    writeFile(envId, path, content, o = {}) {
      const env = live(envId)
      mkdirs(env.files, parentOf(path), o.uid ?? 0)
      env.files.set(path, {
        type: 'file',
        content: typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content),
        mode: o.mode ?? 0o644,
        uid: o.uid ?? 0,
        gid: o.gid ?? 0,
        mtimeMs: o.mtimeMs ?? mtime(),
      })
    },

    readFile(envId, path) {
      const f = live(envId).files.get(path)
      return f?.type === 'file' ? new TextDecoder().decode(f.content) : null
    },

    removeFile(envId, path) {
      removeTree(live(envId).files, path)
    },

    envs: () =>
      [...envs.values()].map((e) => ({
        info: copy(e.info),
        spec: structuredClone(e.spec),
        logs: [...e.logs],
        egress: e.egress.map((l) => ({ ...l })),
        files: new Map([...e.files].map(([p, f]) => [p, { ...f, content: new Uint8Array(f.content) }])),
      })),

    egressAllowed(envId, host, port) {
      const env = live(envId)
      if (!env.spec.egress) return env.spec.allowInternet === true || env.spec.direct !== undefined
      const d = checkEgress(env.spec.egress.allow, host, port)
      env.egress.push({
        at: clock.iso(),
        method: 'CONNECT',
        host,
        port,
        allowed: d.allowed,
        ...(d.reason ? { reason: d.reason } : {}),
      })
      return d.allowed
    },

    async egressLog(envId) {
      return live(envId).egress.map((l) => ({ ...l }))
    },

    appendLog(envId, text) {
      live(envId).logs.push(text)
    },

    stop(envId) {
      live(envId).info.status = 'stopped'
    },

    failNextCreate(err) {
      nextCreateError = err
    },
  }
  return runtime
}

/** The ports `previewTarget` reaches: the exposed ones, and the desktop's. */
const exposedPorts = (spec: EnvSpec) => [...(spec.expose ?? []), ...(spec.desktop ? Object.values(DESKTOP_PORTS) : [])]

const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'

/** Creates `dir` and its missing ancestors as directories. */
function mkdirs(files: Map<string, FakeFile>, dir: string, uid: number) {
  const parts = dir.split('/').filter(Boolean)
  for (let i = 0; i <= parts.length; i++) {
    const p = `/${parts.slice(0, i).join('/')}`
    if (!files.has(p)) files.set(p, { type: 'dir', content: new Uint8Array(), mode: 0o755, uid, gid: uid, mtimeMs: 0 })
  }
}

function removeTree(files: Map<string, FakeFile>, path: string) {
  for (const p of [...files.keys()]) if (p === path || p.startsWith(`${path}/`)) files.delete(p)
}

function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (timer) clearTimeout(timer)
      reject(new ExecAbortedError())
    }
    const timer = Number.isFinite(ms)
      ? setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
      : null
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
