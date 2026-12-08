import type { ContainerRuntime, ExecResult } from './types.ts'

/**
 * Start commands: what an environment runs after it starts and after every restart, as supervised
 * background processes (docs/spec.md "Keeping an app running"). A small POSIX `sh` supervisor runs
 * inside the main container for each command: it starts the command, appends its output to a log,
 * and starts it again when it exits, with a backoff that doubles up to a maximum and starts over
 * once the command ran long enough. The supervisors live and die with the container, so a restart
 * of the harness leaves them running, and a stopped container takes them down with it.
 */

/** Where the supervisors keep their logs and process groups inside the container. */
export const START_DIR = '/tmp/.mp-start'
/** The most start commands one environment may have. */
export const MAX_START_COMMANDS = 8
/** The longest start command. */
export const MAX_START_LENGTH = 2000
/** Restart backoff, seconds: the first wait, the longest, and how long a run must last for the next wait to start over. */
export const START_BACKOFF = { firstS: 1, maxS: 60, resetAfterS: 60 } as const
/** A start log is cut to its last part when it grows past this, at the next restart of its command. */
export const START_LOG_MAX_BYTES = 5_000_000

/** Problems with a list of start commands: non-empty strings, at most `MAX_START_COMMANDS`, none too long or with NUL. */
export function invalidStart(start: unknown): string[] {
  if (start === undefined) return []
  if (!Array.isArray(start)) return ['start must be a list of shell commands']
  const issues: string[] = []
  if (start.length > MAX_START_COMMANDS) issues.push(`at most ${MAX_START_COMMANDS} start commands`)
  for (const c of start) {
    if (typeof c !== 'string' || !c.trim()) issues.push('each start command must be a non-empty string')
    else if (c.length > MAX_START_LENGTH) issues.push(`a start command is longer than ${MAX_START_LENGTH} characters`)
    else if (c.includes('\0')) issues.push('a start command contains NUL')
  }
  return issues
}

/** Quotes a string for POSIX `sh`. */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * The supervisor of one command, run as `sh -c SUPERVISE mp-start <cmd> <log> <first> <max> <reset> <maxlog>`.
 * The wait before restart n (counting from 0 since the last long run) is `first * 2^n`, at most `max`.
 */
const SUPERVISE = `cmd=$1; log=$2; first=$3; max=$4; reset=$5; maxlog=$6
n=0
while :; do
  echo "[mp-start] $(date -u +%Y-%m-%dT%H:%M:%SZ) starting: $cmd" >> "$log"
  t0=$(date +%s)
  sh -c "$cmd" < /dev/null >> "$log" 2>&1
  code=$?
  t1=$(date +%s)
  if [ $((t1 - t0)) -ge "$reset" ]; then n=0; fi
  wait=$first; k=0
  while [ "$k" -lt "$n" ] && [ "$wait" -lt "$max" ]; do wait=$((wait * 2)); k=$((k + 1)); done
  if [ "$wait" -gt "$max" ]; then wait=$max; fi
  n=$((n + 1))
  size=$(wc -c < "$log" 2>/dev/null || echo 0)
  if [ "$size" -gt "$maxlog" ]; then tail -c $((maxlog / 5)) "$log" > "$log.cut" && mv "$log.cut" "$log"; fi
  echo "[mp-start] $(date -u +%Y-%m-%dT%H:%M:%SZ) exited with code $code; restarting in \${wait}s" >> "$log"
  sleep "$wait"
done`

/**
 * The launcher, run as `sh -c LAUNCH mp-start <dir> <first> <max> <reset> <maxlog> <cmd>...`: it stops the
 * supervisors an earlier launch left (each leads its own process group when `setsid` exists, so the
 * command goes with it), then starts one per command, detached, and records their process groups.
 */
const LAUNCH = `d=$1; first=$2; max=$3; reset=$4; maxlog=$5; shift 5
mkdir -p "$d" || exit 1
if [ -f "$d/pids" ]; then
  while read -r p; do
    [ -n "$p" ] || continue
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null
  done < "$d/pids"
fi
: > "$d/pids"
: > "$d/commands"
i=0
for c in "$@"; do
  log="$d/$i.log"
  : > "$log"
  printf '%s\\n' "$c" | tr '\\n' ' ' >> "$d/commands"; echo >> "$d/commands"
  if command -v setsid > /dev/null 2>&1; then
    setsid sh -c ${shQuote(SUPERVISE)} mp-start "$c" "$log" "$first" "$max" "$reset" "$maxlog" < /dev/null > /dev/null 2>&1 &
  else
    sh -c ${shQuote(SUPERVISE)} mp-start "$c" "$log" "$first" "$max" "$reset" "$maxlog" < /dev/null > /dev/null 2>&1 &
  fi
  echo $! >> "$d/pids"
  i=$((i + 1))
done
echo "started $i"`

export interface StartOptions {
  /** Where the logs go. Default `START_DIR`. */
  dir?: string
  /** Backoff, seconds. Default `START_BACKOFF`. */
  backoff?: { firstS: number; maxS: number; resetAfterS: number }
  maxLogBytes?: number
}

/** The argv that (re)starts `commands` under supervision; an empty list stops what an earlier launch started. */
export function startArgv(commands: string[], o: StartOptions = {}): string[] {
  const b = o.backoff ?? START_BACKOFF
  const ints = [b.firstS, b.maxS, b.resetAfterS, o.maxLogBytes ?? START_LOG_MAX_BYTES].map((n) =>
    String(Math.max(1, Math.floor(n))),
  )
  return ['sh', '-c', LAUNCH, 'mp-start', o.dir ?? START_DIR, ...ints, ...commands]
}

/**
 * Starts the commands in the environment's main container, each under a supervisor, replacing the ones
 * an earlier launch started. Returns the launcher's result: exit code 0 when they were started.
 */
export function launchStart(rt: ContainerRuntime, envId: string, commands: string[], o: StartOptions = {}): Promise<ExecResult> {
  return rt.exec(envId, startArgv(commands, o), { timeoutMs: 30_000 })
}

/** The argv that prints the end of each start command's log, with a header naming the command. */
export function startLogsArgv(lines: number, dir = START_DIR): string[] {
  const n = String(Math.max(1, Math.min(5000, Math.floor(lines))))
  return [
    'sh',
    '-c',
    `d=$1; n=$2; i=0
[ -f "$d/commands" ] || exit 0
while IFS= read -r c; do
  echo "── start: $c"
  tail -n "$n" "$d/$i.log" 2>/dev/null
  i=$((i + 1))
done < "$d/commands"`,
    'mp-start-logs',
    dir,
    n,
  ]
}

/** The end of each start command's log (empty when nothing was started, or the environment can't tell). */
export async function startLogs(rt: ContainerRuntime, envId: string, lines = 100, dir = START_DIR): Promise<string> {
  const r = await rt.exec(envId, startLogsArgv(lines, dir), { timeoutMs: 15_000 })
  return r.exitCode === 0 ? r.stdout : ''
}

/** Whether a command is the start launcher (for fakes and tests). */
export const isStartLaunch = (cmd: string[]) => cmd[0] === 'sh' && cmd[1] === '-c' && cmd[3] === 'mp-start'
/** The commands a launcher argv starts. */
export const startCommandsOf = (cmd: string[]) => (isStartLaunch(cmd) ? cmd.slice(9) : [])
