import { DeniedError, ValidationError } from '@mp/core'

/** Items read from one collection at most: Redis answers whole, and is busy for everyone while it does. */
export const MAX_ITEMS = 10_000

/** How a reply becomes a table: `pairs` are field and value (or member and score) in turn. */
export type Shape = 'value' | 'pairs' | 'scan' | 'stream' | 'info'

export interface CommandSpec {
  shape: Shape
  /** Column names of `pairs`. */
  columns?: [string, string]
  /** The command that gives the size of the key it reads whole, or by a range. */
  size?: 'HLEN' | 'SCARD' | 'ZCARD' | 'LLEN' | 'XLEN' | 'STRLEN'
  /** Which arguments bound what it reads: an index range, or an option (`COUNT n`, `LIMIT offset n`). */
  bound?: 'index' | 'count' | 'limit'
}

const value: CommandSpec = { shape: 'value' }

/**
 * The commands that run: an allowlist, so a command (or a module's) nobody thought of is refused. Left out though they
 * only read: `KEYS` (walks everything at once), set operations over whole sets, `CONFIG`, `CLIENT` and `ACL` (they
 * show passwords), and `EVAL_RO` and `FCALL_RO` (code).
 */
export const COMMANDS: Record<string, CommandSpec> = {
  GET: { ...value, size: 'STRLEN' },
  MGET: value,
  GETRANGE: value,
  STRLEN: value,
  EXISTS: value,
  TYPE: value,
  TTL: value,
  PTTL: value,
  EXPIRETIME: value,
  DBSIZE: value,
  PING: value,
  TIME: value,
  RANDOMKEY: value,
  GETBIT: value,
  BITCOUNT: value,
  PFCOUNT: value,
  INFO: { shape: 'info' },
  SCAN: { shape: 'scan' },
  HGET: value,
  HMGET: value,
  HEXISTS: value,
  HLEN: value,
  HSTRLEN: value,
  HGETALL: { shape: 'pairs', columns: ['field', 'value'], size: 'HLEN' },
  HKEYS: { ...value, size: 'HLEN' },
  HVALS: { ...value, size: 'HLEN' },
  HSCAN: { shape: 'scan' },
  LLEN: value,
  LINDEX: value,
  LRANGE: { ...value, size: 'LLEN', bound: 'index' },
  SCARD: value,
  SISMEMBER: value,
  SMISMEMBER: value,
  SMEMBERS: { ...value, size: 'SCARD' },
  SSCAN: { shape: 'scan' },
  ZCARD: value,
  ZCOUNT: value,
  ZSCORE: value,
  ZMSCORE: value,
  ZRANK: value,
  ZREVRANK: value,
  ZRANGE: { ...value, size: 'ZCARD', bound: 'index' },
  ZREVRANGE: { ...value, size: 'ZCARD', bound: 'index' },
  ZRANGEBYSCORE: { ...value, size: 'ZCARD', bound: 'limit' },
  ZREVRANGEBYSCORE: { ...value, size: 'ZCARD', bound: 'limit' },
  ZSCAN: { shape: 'scan' },
  XLEN: value,
  XRANGE: { shape: 'stream', size: 'XLEN', bound: 'count' },
  XREVRANGE: { shape: 'stream', size: 'XLEN', bound: 'count' },
  GEOPOS: value,
  GEODIST: value,
}

/** Two-word commands, by their first word. */
const SUBCOMMANDS: Record<string, string[]> = {
  OBJECT: ['ENCODING', 'IDLETIME', 'FREQ'],
  MEMORY: ['USAGE'],
  XINFO: ['STREAM', 'GROUPS'],
}

export function specOf(args: string[]): CommandSpec {
  const name = args[0]!.toUpperCase()
  const spec = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
  if (spec) return spec
  if (Object.hasOwn(SUBCOMMANDS, name) && SUBCOMMANDS[name]!.includes(args[1]?.toUpperCase() ?? ''))
    return name === 'XINFO' ? { shape: 'pairs', columns: ['field', 'value'] } : value
  if (name === 'KEYS') throw new DeniedError('KEYS walks the whole database at once: use SCAN 0 MATCH <pattern> COUNT 1000')
  throw new DeniedError(`${name} is not a command that runs here: only ${Object.keys(COMMANDS).join(', ')}`)
}

/** Splits a command line into arguments: spaces separate them, quotes (single or double) keep them together. */
export function splitCommand(line: string): string[] {
  const out: string[] = []
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\{\{\s*\w+\s*\}\}|[^\s"'])+)(?=\s|$)/gy
  const text = line.trimEnd()
  while (re.lastIndex < text.length) {
    const from = re.lastIndex
    const m = re.exec(text)
    if (!m) throw new ValidationError(`could not read the command from character ${from + 1}: check its quotes`)
    const quoted = m[1] ?? m[2]
    out.push(quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : m[0].trim())
  }
  return out
}

const intAfter = (args: string[], word: string, offset = 1): number | undefined => {
  const i = args.findIndex((a, n) => n > 0 && a.toUpperCase() === word)
  return i < 0 ? undefined : Number(args[i + offset])
}

/** How many items the arguments let through at most, or undefined when they don't say. */
export function boundOf(spec: CommandSpec, args: string[]): number | undefined {
  if (spec.bound === 'count') return intAfter(args, 'COUNT')
  if (spec.bound === 'limit') return intAfter(args, 'LIMIT', 2)
  if (spec.bound !== 'index') return undefined
  // ZRANGE … BYSCORE or BYLEX: the range isn't of indexes.
  if (args.some((a) => ['BYSCORE', 'BYLEX'].includes(a.toUpperCase()))) return intAfter(args, 'LIMIT', 2)
  const [from, to] = [Number(args[2]), Number(args[3])]
  return Number.isInteger(from) && Number.isInteger(to) && from < 0 === to < 0 ? Math.max(0, to - from + 1) : undefined
}

/** Refuses a scan step so big that it stalls the server. */
export function checkScan(spec: CommandSpec, args: string[]): void {
  const count = spec.shape === 'scan' ? intAfter(args, 'COUNT') : undefined
  if (count !== undefined && !(count <= MAX_ITEMS)) throw new ValidationError(`COUNT must be at most ${MAX_ITEMS}`)
}
