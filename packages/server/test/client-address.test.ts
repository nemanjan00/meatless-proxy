import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config.ts'
import { normalizeAddress, parseTrustProxy, resolveClientAddress } from '../src/http/client-address.ts'
import { PORT_MODE_WARNING, portModeShared } from '../src/previews/index.ts'
import { testApp } from './helpers.ts'

const xff = (forwardedFor: string, realIp?: string) => ({ forwardedFor, ...(realIp ? { realIp } : {}) })

describe('parseTrustProxy', () => {
  it('reads off, true, hops and CIDR lists', () => {
    for (const v of [undefined, '', '0', 'false', 'off', 'no']) expect(parseTrustProxy(v)).toBe(false)
    expect(parseTrustProxy('true')).toEqual({ hops: 1, header: 'x-forwarded-for' })
    expect(parseTrustProxy('yes')).toEqual({ hops: 1, header: 'x-forwarded-for' })
    expect(parseTrustProxy('1')).toEqual({ hops: 1, header: 'x-forwarded-for' })
    expect(parseTrustProxy('3')).toEqual({ hops: 3, header: 'x-forwarded-for' })
    expect(parseTrustProxy(' 10.0.0.0/8, 192.0.2.7 ,2001:db8::/32')).toEqual({
      cidrs: ['10.0.0.0/8', '192.0.2.7', '2001:db8::/32'],
      header: 'x-forwarded-for',
    })
    expect(parseTrustProxy('loopback')).toEqual({ cidrs: ['127.0.0.0/8', '::1/128'], header: 'x-forwarded-for' })
    expect(parseTrustProxy('true', 'X-Real-IP')).toEqual({ hops: 1, header: 'x-real-ip' })
  })

  it('refuses what it cannot read', () => {
    for (const v of ['maybe', '10.0.0.0/33', '10.0.0/8', '::1/129', '10.0.0.0/8/1', ',', '999', '1.2.3.4/x'])
      expect(() => parseTrustProxy(v), v).toThrow(/TRUST_PROXY/)
    expect(() => parseTrustProxy('true', 'forwarded')).toThrow(/TRUST_PROXY_HEADER/)
    expect(() => parseTrustProxy(undefined, 'x-real-ip')).toThrow(/needs TRUST_PROXY/)
  })

  it('is validated at startup, naming the variable', () => {
    expect(() => loadConfig({ TRUST_PROXY: 'sure' })).toThrow(ConfigError)
    expect(() => loadConfig({ TRUST_PROXY_HEADER: 'x-real-ip' })).toThrow(/TRUST_PROXY_HEADER/)
    expect(loadConfig({}).TRUST_PROXY).toBe(false)
    expect(loadConfig({ TRUST_PROXY: '1' }).TRUST_PROXY).toEqual({ hops: 1, header: 'x-forwarded-for' })
    expect(loadConfig({ TRUST_PROXY: 'private', TRUST_PROXY_HEADER: 'x-real-ip' }).TRUST_PROXY).toMatchObject({
      header: 'x-real-ip',
    })
  })
})

describe('normalizeAddress', () => {
  it('drops ports, brackets and the IPv4-mapped prefix, and refuses non-addresses', () => {
    expect(normalizeAddress(' 203.0.113.5 ')).toBe('203.0.113.5')
    expect(normalizeAddress('203.0.113.5:4711')).toBe('203.0.113.5')
    expect(normalizeAddress('[2001:DB8::1]:443')).toBe('2001:db8::1')
    expect(normalizeAddress('[2001:db8::1]')).toBe('2001:db8::1')
    expect(normalizeAddress('::ffff:198.51.100.2')).toBe('198.51.100.2')
    expect(normalizeAddress('"192.0.2.1"')).toBe('192.0.2.1')
    for (const bad of ['', 'unknown', 'evil.example.com', '1.2.3', '1.2.3.4.5', '<script>', '2001:db8::1:80:', '_hidden'])
      expect(normalizeAddress(bad), bad).toBeNull()
  })
})

describe('resolveClientAddress', () => {
  const proxy = '10.0.0.2'

  it('without a trusted proxy, is the socket and ignores the headers', () => {
    expect(resolveClientAddress('203.0.113.9', xff('198.51.100.1'), false)).toBe('203.0.113.9')
    expect(resolveClientAddress('::ffff:203.0.113.9', xff('198.51.100.1'), false)).toBe('203.0.113.9')
    expect(resolveClientAddress(undefined, xff('198.51.100.1'), false, 'local')).toBe('local')
  })

  it('one hop takes the last entry, never a spoofed leftmost one', () => {
    const one = parseTrustProxy('true')
    expect(resolveClientAddress(proxy, xff('203.0.113.9'), one)).toBe('203.0.113.9')
    // The client sent its own X-Forwarded-For; the proxy appended the real address.
    expect(resolveClientAddress(proxy, xff('1.1.1.1, 203.0.113.9'), one)).toBe('203.0.113.9')
    expect(resolveClientAddress(proxy, xff('1.1.1.1,2.2.2.2 , 203.0.113.9'), one)).toBe('203.0.113.9')
    // Each spoofed value lands on the same key: rotating it doesn't get round a limit.
    const keys = new Set(['5.5.5.1', '5.5.5.2', '5.5.5.3'].map((f) => resolveClientAddress(proxy, xff(`${f}, 203.0.113.9`), one)))
    expect([...keys]).toEqual(['203.0.113.9'])
    // No header: the proxy itself.
    expect(resolveClientAddress(proxy, {}, one)).toBe(proxy)
    // Several header lines are one list.
    expect(resolveClientAddress(proxy, { forwardedFor: ['1.1.1.1', '203.0.113.9'] }, one)).toBe('203.0.113.9')
  })

  it('N hops take the Nth entry from the right, or the leftmost when there are fewer', () => {
    const two = parseTrustProxy('2')
    expect(resolveClientAddress(proxy, xff('1.1.1.1, 203.0.113.9, 10.0.0.1'), two)).toBe('203.0.113.9')
    expect(resolveClientAddress(proxy, xff('203.0.113.9'), two)).toBe('203.0.113.9')
    const three = parseTrustProxy('3')
    expect(resolveClientAddress(proxy, xff('1.1.1.1, 203.0.113.9, 10.0.0.3, 10.0.0.1'), three)).toBe('203.0.113.9')
  })

  it('a CIDR list skips trusted proxies from the right and trusts headers only from them', () => {
    const cidrs = parseTrustProxy('10.0.0.0/8, 192.0.2.10')
    expect(resolveClientAddress(proxy, xff('1.1.1.1, 203.0.113.9, 192.0.2.10, 10.1.2.3'), cidrs)).toBe('203.0.113.9')
    // A client that reaches the server directly can't forge its address.
    expect(resolveClientAddress('203.0.113.66', xff('198.51.100.1'), cidrs)).toBe('203.0.113.66')
    // Every hop trusted: the leftmost.
    expect(resolveClientAddress(proxy, xff('10.9.9.9, 10.0.0.1'), cidrs)).toBe('10.9.9.9')
    // Named ranges.
    expect(resolveClientAddress('172.18.0.3', xff('203.0.113.9'), parseTrustProxy('private'))).toBe('203.0.113.9')
    expect(resolveClientAddress('::ffff:127.0.0.1', xff('203.0.113.9'), parseTrustProxy('loopback'))).toBe('203.0.113.9')
  })

  it('handles IPv6 on the socket, in the header and in the ranges', () => {
    const v6 = parseTrustProxy('2001:db8:aaaa::/48')
    expect(resolveClientAddress('2001:db8:aaaa::1', xff('2001:db8:ffff::5, 2001:db8:aaaa::2'), v6)).toBe('2001:db8:ffff::5')
    expect(resolveClientAddress('2001:db8:aaaa::1', xff('[2001:DB8:FFFF::5]:5555'), v6)).toBe('2001:db8:ffff::5')
    expect(resolveClientAddress('2001:db8:bbbb::1', xff('2001:db8:ffff::5'), v6)).toBe('2001:db8:bbbb::1')
    expect(resolveClientAddress('::1', xff('2001:db8:ffff::5'), parseTrustProxy('1'))).toBe('2001:db8:ffff::5')
  })

  it('stops at a malformed entry and keeps the last good address', () => {
    const one = parseTrustProxy('true')
    expect(resolveClientAddress(proxy, xff('203.0.113.9, garbage'), one)).toBe(proxy)
    expect(resolveClientAddress(proxy, xff(''), one)).toBe(proxy)
    expect(resolveClientAddress(proxy, xff(' , '), one)).toBe(proxy)
    const cidrs = parseTrustProxy('10.0.0.0/8')
    expect(resolveClientAddress(proxy, xff('203.0.113.9, nope, 10.0.0.1'), cidrs)).toBe('10.0.0.1')
    expect(resolveClientAddress(proxy, xff('evil, 203.0.113.9, 10.0.0.1'), cidrs)).toBe('203.0.113.9')
    // A socket that isn't an address: as before, no headers.
    expect(resolveClientAddress('weird', xff('203.0.113.9'), one)).toBe('weird')
  })

  it('takes X-Real-IP only when configured, and only from a trusted peer', () => {
    const real = parseTrustProxy('10.0.0.0/8', 'x-real-ip')
    expect(resolveClientAddress(proxy, xff('1.1.1.1', '203.0.113.9'), real)).toBe('203.0.113.9')
    expect(resolveClientAddress('203.0.113.66', xff('1.1.1.1', '198.51.100.1'), real)).toBe('203.0.113.66')
    expect(resolveClientAddress(proxy, xff('1.1.1.1', 'nonsense'), real)).toBe(proxy)
    expect(resolveClientAddress(proxy, { realIp: ['203.0.113.9', '1.1.1.1'] }, real)).toBe(proxy)
    // Not configured: ignored.
    expect(resolveClientAddress(proxy, xff('203.0.113.9', '1.1.1.1'), parseTrustProxy('10.0.0.0/8'))).toBe('203.0.113.9')
  })
})

describe('rate limits behind a proxy', () => {
  // What @hono/node-server passes as the env: the socket of the proxy's connection.
  const behind = () => ({ incoming: { socket: { remoteAddress: '10.0.0.2' } } })

  it('spoofed leftmost X-Forwarded-For entries do not get round the sign-in limit', async () => {
    const t = await testApp({ workers: false, env: { TRUST_PROXY: 'true' } })
    try {
      const login = (i: number, spoof: string) =>
        t.a.app.request(`/auth/login?token=mpl_guess${i}`, { headers: { 'x-forwarded-for': `${spoof}, 203.0.113.9` } }, behind())
      for (let i = 0; i < 20; i++)
        expect((await login(i, `198.51.100.${i}`)).headers.get('location')).toBe('/login?error=invalid_link')
      expect((await login(99, '198.51.100.200')).headers.get('location')).toBe('/login?error=too_many_attempts')
      // Another client behind the same proxy has its own budget.
      const other = await t.a.app.request(
        '/auth/login?token=mpl_guess',
        { headers: { 'x-forwarded-for': '203.0.113.10' } },
        behind(),
      )
      expect(other.headers.get('location')).toBe('/login?error=invalid_link')
    } finally {
      await t.close()
    }
  })

  it('webhooks count per real client, not per spoofed header, and ignore the header without TRUST_PROXY', async () => {
    for (const env of [{ TRUST_PROXY: '1', WEBHOOK_RATE_LIMIT: '2' }, { WEBHOOK_RATE_LIMIT: '2' }] as Record<string, string>[]) {
      const t = await testApp({ workers: false, env })
      try {
        const post = (spoof: string) =>
          t.a.app.request(
            '/webhooks/nope',
            { method: 'POST', headers: { 'x-forwarded-for': `${spoof}, 203.0.113.9` }, body: '{}' },
            behind(),
          )
        const statuses: number[] = []
        for (let i = 0; i < 3; i++) statuses.push((await post(`198.51.100.${i}`)).status)
        expect(statuses[2], JSON.stringify(env)).toBe(429)
        expect(statuses[0], JSON.stringify(env)).not.toBe(429)
      } finally {
        await t.close()
      }
    }
  })
})

describe('port mode warning', () => {
  it('says so when more than one person can sign in', async () => {
    const t = await testApp({ workers: false })
    try {
      const s = t.a.services
      await t.admin()
      expect(await portModeShared(s)).toBe(false)
      await s.directory.contacts.create({ name: 'Bo', kind: 'person', access: 'none' } as any)
      expect(await portModeShared(s)).toBe(false)
      await s.directory.contacts.create({ name: 'Ana', kind: 'person', access: 'viewer' } as any)
      expect(await portModeShared(s)).toBe(true)
      expect(PORT_MODE_WARNING).toMatch(/PREVIEW_DOMAIN/)
    } finally {
      await t.close()
    }
  })
})
