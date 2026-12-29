import { describe, expect, it } from 'vitest'
import { DATABASE_TYPES, type DatabaseFields, databaseUrl } from '../src/index.ts'

const type = (id: string) => DATABASE_TYPES.find((t) => t.id === id)!
const url = (id: string, f: Partial<DatabaseFields>) =>
  databaseUrl(type(id), {
    host: 'db.example.com',
    port: '',
    username: '',
    password: '',
    database: '',
    tls: 'off',
    authDatabase: '',
    apiKey: '',
    ...f,
  })

describe('databaseUrl', () => {
  it('keeps every character of a login', () => {
    const password = 'p@ss/w:rd?#%& é'
    const u = new URL(url('postgres', { username: 're@der', password, database: 'my shop' }))
    expect([u.username, u.password, u.pathname].map(decodeURIComponent)).toEqual(['re@der', password, '/my shop'])
    expect(u.host).toBe('db.example.com:5432')
  })

  it('says TLS as each driver wants it', () => {
    expect(url('postgres', { database: 'a', tls: 'verify' })).toMatch(/\?sslmode=verify-full$/)
    expect(url('timescale', { database: 'a', tls: 'insecure' })).toMatch(/\?uselibpqcompat=true&sslmode=require$/)
    expect(url('redis', { tls: 'verify' })).toBe('rediss://db.example.com:6379/0')
    expect(url('mongodb', { database: 'a', tls: 'insecure', authDatabase: 'admin' })).toBe(
      'mongodb://db.example.com:27017/a?tls=true&tlsAllowInvalidCertificates=true&authSource=admin',
    )
    expect(url('elasticsearch', {})).toBe('http://db.example.com:9200')
    expect(url('opensearch', { tls: 'verify' })).toBe('https://db.example.com:9200')
  })

  it('takes a Redis password alone, an API key instead of a login, and an IPv6 host', () => {
    expect(new URL(url('valkey', { password: 'x' })).password).toBe('x')
    const key = new URL(url('elasticsearch', { apiKey: 'a+b==', username: 'left over', password: 'x' }))
    expect([key.searchParams.get('api_key'), key.username]).toEqual(['a+b==', ''])
    expect(url('redis', { host: '::1', port: '1' })).toBe('redis://[::1]:1/0')
  })

  it('says what is missing or in the wrong field', () => {
    expect(() => url('postgres', { host: ' ' })).toThrow(/host/)
    expect(() => url('postgres', { host: 'postgres://x', database: 'a' })).toThrow(/switch to URL/)
    expect(() => url('postgres', { host: 'x:5432', database: 'a' })).toThrow(/port goes in its own/)
    expect(() => url('postgres', { port: '99999', database: 'a' })).toThrow(/65535/)
    expect(() => url('postgres', {})).toThrow(/database/)
    expect(() => url('redis', { database: 'cache' })).toThrow(/number/)
    expect(() => url('mongodb', { database: 'a', password: 'x' })).toThrow(/username/)
  })
})
