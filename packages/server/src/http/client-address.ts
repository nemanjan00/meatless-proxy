import { BlockList, isIP } from 'node:net'

/**
 * Which reverse proxies in front of the server are trusted (`TRUST_PROXY`), and so which address is the client's.
 * Rate limits and audit key on it, so it must be one a client can't choose: never the leftmost `X-Forwarded-For`
 * entry, which the client writes itself, but the right-most one that isn't a trusted proxy.
 */
export interface ProxyTrust {
  /** Trust this many hops, the socket's peer being the first: `1` takes the last `X-Forwarded-For` entry. */
  hops?: number
  /** Trust peers in these ranges (CIDRs or single addresses), skipped from the right. */
  cidrs?: string[]
  /** Where the client's address is: walked from `x-forwarded-for`, or `x-real-ip` as set by the trusted peer. */
  header: 'x-forwarded-for' | 'x-real-ip'
}

/** `false`: no proxy is trusted and the client is the socket's peer. */
export type TrustProxy = ProxyTrust | false

const MAX_HOPS = 20

const NAMED: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  private: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
}

/**
 * Parses `TRUST_PROXY` (and `TRUST_PROXY_HEADER`): off (`false`, `0`, unset), `true` (one hop), a number of hops, or
 * a comma-separated list of CIDRs, addresses and the names `loopback`, `private`, `linklocal`. Throws a message.
 */
export function parseTrustProxy(raw: string | boolean | undefined, header?: string): TrustProxy {
  const h = (header ?? '').trim().toLowerCase() || 'x-forwarded-for'
  if (h !== 'x-forwarded-for' && h !== 'x-real-ip') throw new Error('TRUST_PROXY_HEADER: must be x-forwarded-for or x-real-ip')
  const v = typeof raw === 'boolean' ? String(raw) : (raw ?? '').trim().toLowerCase()
  if (['', '0', 'false', 'no', 'off'].includes(v)) {
    if (header?.trim()) throw new Error('TRUST_PROXY_HEADER: needs TRUST_PROXY')
    return false
  }
  if (['true', 'yes', 'on'].includes(v)) return { hops: 1, header: h }
  if (/^\d+$/.test(v)) {
    const hops = Number(v)
    if (hops > MAX_HOPS) throw new Error(`TRUST_PROXY: at most ${MAX_HOPS} hops`)
    return { hops, header: h }
  }
  const cidrs: string[] = []
  for (const item of v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)) {
    if (NAMED[item]) {
      cidrs.push(...NAMED[item])
      continue
    }
    if (!parseCidr(item))
      throw new Error(
        `TRUST_PROXY: "${item}" is not a CIDR or address; use true, a number of hops, or CIDRs (e.g. 10.0.0.0/8, loopback, private)`,
      )
    cidrs.push(item)
  }
  if (!cidrs.length) throw new Error('TRUST_PROXY: empty list')
  return { cidrs, header: h }
}

function parseCidr(s: string): { net: string; prefix: number; type: 'ipv4' | 'ipv6' } | null {
  const [addr, bits, extra] = s.split('/')
  if (extra !== undefined || !addr) return null
  const ip = normalizeAddress(addr)
  if (!ip) return null
  const family = isIP(ip)
  const max = family === 4 ? 32 : 128
  if (bits !== undefined && !/^\d{1,3}$/.test(bits)) return null
  const prefix = bits === undefined ? max : Number(bits)
  if (prefix > max) return null
  return { net: ip, prefix, type: family === 4 ? 'ipv4' : 'ipv6' }
}

const lists = new WeakMap<string[], BlockList>()
function blockList(cidrs: string[]): BlockList {
  let list = lists.get(cidrs)
  if (!list) {
    list = new BlockList()
    for (const c of cidrs) {
      const p = parseCidr(c)
      if (p) list.addSubnet(p.net, p.prefix, p.type)
    }
    lists.set(cidrs, list)
  }
  return list
}

/**
 * An address as it appears in a header or on a socket, without port, brackets or IPv4-mapped prefix; null when it
 * isn't an IP address.
 */
export function normalizeAddress(raw: string | undefined | null): string | null {
  if (!raw) return null
  let s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) s = s.slice(1, -1)
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s)
  if (bracketed) s = bracketed[1]!
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(s)) s = s.slice(0, s.lastIndexOf(':'))
  s = s.toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/.exec(s)
  if (mapped) s = mapped[1]!
  return isIP(s) ? s : null
}

function trusted(addr: string, hop: number, trust: ProxyTrust): boolean {
  if (trust.hops !== undefined) return hop < trust.hops
  if (!trust.cidrs) return false
  const family = isIP(addr)
  return !!family && blockList(trust.cidrs).check(addr.split('%')[0]!, family === 4 ? 'ipv4' : 'ipv6')
}

function headerValue(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v.join(',') : (v ?? '')
}

/**
 * The client's address. Without a trusted proxy it is the socket's peer. Behind one, `X-Forwarded-For` is walked
 * from the right (the socket's peer first) past every trusted proxy, and the first address that isn't one is the
 * client's: entries to its left were written by the client and are never used. An entry that isn't an address stops
 * the walk at the last good one. With `header: 'x-real-ip'` the trusted peer's `X-Real-IP` is taken instead.
 */
export function resolveClientAddress(
  peer: string | undefined,
  headers: { forwardedFor?: string | string[]; realIp?: string | string[] },
  trust: TrustProxy,
  fallback = 'unknown',
): string {
  const socket = normalizeAddress(peer)
  if (!trust || !socket) return socket ?? peer ?? fallback
  if (!trusted(socket, 0, trust)) return socket
  if (trust.header === 'x-real-ip') return normalizeAddress(headerValue(headers.realIp)) ?? socket
  const chain = headerValue(headers.forwardedFor).split(',').reverse()
  let last = socket
  for (let i = 0; i < chain.length; i++) {
    if (!chain[i]!.trim() && i === 0 && chain.length === 1) break // no header
    const addr = normalizeAddress(chain[i])
    if (!addr) return last
    if (!trusted(addr, i + 1, trust)) return addr
    last = addr
  }
  return last
}
