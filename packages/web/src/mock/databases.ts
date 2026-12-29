import { type ApiClient, ApiRequestError, type DatabaseEngineName, type DatabaseInfo } from '@mp/api'
import { EMP, mockId } from './data.ts'

type DatabasesApi = Pick<
  ApiClient,
  'databases' | 'createDatabase' | 'updateDatabase' | 'deleteDatabase' | 'checkDatabase' | 'testDatabase'
>

const ENGINES: Record<string, { engine: DatabaseEngineName; version: string }> = {
  'postgres:': { engine: 'postgres', version: 'PostgreSQL 18.1' },
  'redis:': { engine: 'redis', version: 'Redis 8.0.2' },
  'mongodb:': { engine: 'mongo', version: 'MongoDB 8.0.4' },
  'https:': { engine: 'elastic', version: 'Elasticsearch 9.1.0' },
}

/** Databases in the mock: one per engine it can be given. A URL with the user `writer` is refused, as a login that may write. */
export function createMockDatabasesApi(h: { iso(): string; delay<T>(v: T): Promise<T> }): DatabasesApi {
  let list: DatabaseInfo[] = [
    {
      id: mockId('edb', 1),
      employeeId: EMP.billing,
      name: 'analytics',
      engine: 'postgres',
      description: 'Orders, signups and invoices, copied from production every hour.',
      target: 'db.example.com:5432/analytics',
      version: 'PostgreSQL 18.1, TimescaleDB 2.24.0',
      readOnlyLogin: true,
      savedQueries: 3,
      createdAt: h.iso(),
      updatedAt: h.iso(),
    },
  ]
  const look = (url: string) => {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new ApiRequestError(
        422,
        'validation',
        'the connection URL must look like postgres://user:pass@db.example.com:5432/database',
      )
    }
    const found = ENGINES[u.protocol]
    if (!found)
      throw new ApiRequestError(
        422,
        'validation',
        'the connection URL must start with postgres://, redis://, mongodb:// or https://',
      )
    if (u.username === 'writer')
      throw new ApiRequestError(422, 'validation', 'only read-only logins are accepted. This login may change 12 tables.')
    return { ...found, target: `${u.host}${u.pathname}`, readOnlyLogin: true }
  }
  const find = (id: string) => {
    const d = list.find((x) => x.id === id)
    if (!d) throw new ApiRequestError(404, 'not_found', `employee_database ${id} not found`)
    return d
  }
  return {
    databases: (employeeId) => h.delay(list.filter((d) => d.employeeId === employeeId)),
    async createDatabase(body) {
      if (list.some((d) => d.employeeId === body.employeeId && d.name === body.name))
        throw new ApiRequestError(409, 'conflict', `this employee already has a database named ${body.name}`)
      const database: DatabaseInfo = {
        id: mockId('edb', list.length + 1),
        employeeId: body.employeeId,
        name: body.name,
        ...look(body.url),
        ...(body.description ? { description: body.description } : {}),
        savedQueries: 0,
        createdAt: h.iso(),
        updatedAt: h.iso(),
      }
      list = [...list, database]
      return h.delay({ database, warnings: [] })
    },
    async updateDatabase(id, patch) {
      const { url, ...rest } = patch
      const database = { ...find(id), ...(url ? look(url) : {}), ...rest, updatedAt: h.iso() }
      list = list.map((d) => (d.id === id ? database : d))
      return h.delay({ database, warnings: [] })
    },
    async deleteDatabase(id) {
      find(id)
      list = list.filter((d) => d.id !== id)
      await h.delay(null)
    },
    async testDatabase({ url }) {
      try {
        const { version, readOnlyLogin } = look(url)
        return await h.delay({ ok: true, version, readOnlyLogin, warnings: [] })
      } catch (e) {
        return h.delay({ ok: false, error: (e as Error).message, warnings: [] })
      }
    },
    async checkDatabase(id) {
      const { version, readOnlyLogin } = find(id)
      return h.delay({ ok: true, version, readOnlyLogin, warnings: [] })
    },
  }
}
