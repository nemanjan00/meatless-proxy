import type * as Api from '@mp/api'
import type { DatabaseCheck } from '@mp/database'
import { errorMessage, NotFoundError } from '@mp/core'
import type { DatabaseRecord } from '@mp/databases'
import type { Actor } from '@mp/store'
import { type Context, Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import type { Services } from '../services.ts'
import { BadRequestError, jsonBody } from './util.ts'

/**
 * The databases API (admins only, see GUARD_RULES): `GET /api/databases?employeeId=`, `POST`, `PATCH /:id`,
 * `DELETE /:id`, `POST /test` (a URL that isn't kept), `POST /:id/check`. No answer holds a connection URL.
 */
export function databaseRoutes(s: Services): Hono {
  const app = new Hono()
  const actor = (c: Context): Actor => ({ type: 'contact', id: principalOf(c).contactId })
  const text = (body: Record<string, unknown>, field: string): string | undefined => {
    const v = body[field]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string' || v.length > 4000) throw new BadRequestError(`${field} must be text of at most 4000 characters`)
    return v.trim()
  }
  const info = async (r: DatabaseRecord): Promise<Api.DatabaseInfo> => {
    const { employeeId, name, engine, description, target, version, readOnlyLogin } = r.data
    const saved = await s.databases.queries.search(employeeId)
    return {
      id: r.id,
      employeeId,
      name,
      engine,
      ...(description ? { description } : {}),
      target,
      version,
      readOnlyLogin,
      savedQueries: saved.filter((q) => q.data.database === name).length,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }
  }

  app.get('/api/databases', async (c) => {
    const employeeId = c.req.query('employeeId')
    if (!employeeId) throw new BadRequestError('employeeId is missing')
    return c.json((await Promise.all((await s.databases.list(employeeId)).map(info))) satisfies Api.DatabaseInfo[])
  })

  app.post('/api/databases', async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c)
    const employeeId = text(body, 'employeeId') ?? ''
    if (!(await s.directory.employees.get(employeeId))) throw new NotFoundError('employee', employeeId)
    const [description, engine] = [text(body, 'description'), text(body, 'engine')]
    const { database, warnings } = await s.databases.create(
      {
        employeeId,
        name: text(body, 'name') ?? '',
        url: text(body, 'url') ?? '',
        ...(description ? { description } : {}),
        ...(engine ? { engine } : {}),
      },
      actor(c),
    )
    return c.json({ database: await info(database), warnings } satisfies Api.DatabaseChecked, 201)
  })

  app.patch('/api/databases/:id', async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c)
    const [url, description] = [text(body, 'url'), text(body, 'description')]
    const { database, warnings } = await s.databases.update(
      c.req.param('id'),
      { ...(url ? { url } : {}), ...(description !== undefined ? { description } : {}) },
      actor(c),
    )
    return c.json({ database: await info(database), warnings } satisfies Api.DatabaseChecked)
  })

  app.delete('/api/databases/:id', async (c) => {
    await s.databases.remove(c.req.param('id'), actor(c))
    return c.body(null, 204)
  })

  /** How a connection went, as an answer: a failure is what was asked about, not an error of the request. */
  const tried = async (check: () => Promise<DatabaseCheck>): Promise<Api.DatabaseTest> => {
    try {
      const { version, readOnly, warnings } = await check()
      return { ok: true, version, readOnlyLogin: readOnly === true, warnings }
    } catch (err) {
      if (err instanceof NotFoundError) throw err
      return { ok: false, error: errorMessage(err), warnings: [] }
    }
  }

  app.post('/api/databases/test', async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c)
    const [url, engine] = [text(body, 'url') ?? '', text(body, 'engine')]
    return c.json(await tried(() => s.databases.test({ url, ...(engine ? { engine } : {}) })))
  })

  app.post('/api/databases/:id/check', async (c) => c.json(await tried(() => s.databases.check(c.req.param('id')))))

  return app
}
