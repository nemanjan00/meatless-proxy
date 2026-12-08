import type * as Api from '@mp/api'
import type { Session } from '@mp/sessions'
import type { Services } from '../services.ts'
import type { Principal } from './guard.ts'
import { ChatVisibility, markOf } from './visibility.ts'

/** How many sessions `GET /api/shared` lists, newest first. */
const MAX_SESSIONS = 50

/**
 * The sessions shared with a person: private work from DMs they're in (docs/spec.md "Guests"). These are
 * exactly the sessions a guest may open; anyone else gets the same list, their own DMs' work.
 */
export async function sharedSessions(
  s: Pick<Services, 'records' | 'chat' | 'store' | 'sessions' | 'directory'>,
  p: Pick<Principal, 'contactId'>,
): Promise<Api.SharedSession[]> {
  const vis = new ChatVisibility(s)
  const page = await s.records.query<Session['data']>('session', {
    where: [{ field: 'private', op: 'exists', value: true }],
    orderBy: { field: 'updatedAt', dir: 'desc' },
    limit: 100_000,
  })
  const out: Api.SharedSession[] = []
  const names = new Map<string, string>()
  for (const x of page.items) {
    if (out.length >= MAX_SESSIONS) break
    const mark = markOf(x)
    if (!mark || !(await vis.canReadMark({ contactId: p.contactId }, mark))) continue
    const employeeId = x.data.employeeId
    if (!names.has(employeeId)) names.set(employeeId, (await s.directory.employees.get(employeeId))?.data.name ?? employeeId)
    out.push({
      id: x.id,
      title: x.data.title,
      employeeId,
      employeeName: names.get(employeeId)!,
      status: x.data.status,
      updatedAt: x.updatedAt,
    })
  }
  return out
}
