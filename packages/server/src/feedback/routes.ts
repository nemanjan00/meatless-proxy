import type * as Api from '@mp/api'
import { DeniedError, NotFoundError, ValidationError } from '@mp/core'
import { Hono } from 'hono'
import { principalOf } from '../auth/guard.ts'
import { ChatVisibility } from '../auth/visibility.ts'
import { BadRequestError, jsonBody } from '../http/util.ts'
import type { Services } from '../services.ts'
import { FEEDBACK_RATINGS, type Feedback, type FeedbackRating } from './index.ts'

/** Usage → Activity's ranges, in hours. */
const RANGE_HOURS: Record<Api.ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }

/**
 * Feedback's HTTP API (docs/spec.md#feedback-on-replies): harness chat's 👍 / 👎 / "save as note" on an employee's
 * message, a session's feedback, and Usage → Activity's satisfaction per employee (admins).
 */
export function feedbackRoutes(s: Services): Hono {
  const app = new Hono()
  const vis = new ChatVisibility(s)

  const view = async (f: Feedback): Promise<Api.FeedbackItem> => {
    const name = f.data.contactId ? (await s.directory.contacts.get(f.data.contactId))?.data.name : undefined
    const { eventId: _e, by: _b, ...data } = f.data
    return { id: f.id, ...data, ...(name ? { name } : {}) } as Api.FeedbackItem
  }

  app.post('/api/chat/messages/:id/feedback', async (c) => {
    const body = await jsonBody<{ rating?: unknown; comment?: unknown }>(c)
    if (!FEEDBACK_RATINGS.includes(body.rating as FeedbackRating))
      throw new BadRequestError('rating must be positive, negative or note')
    if (body.comment !== undefined && body.comment !== null && typeof body.comment !== 'string')
      throw new BadRequestError('comment must be a string')
    const me = principalOf(c).contactId
    const msg = await s.chat.getMessage(c.req.param('id'))
    if (!msg || !(await vis.canSeeChannel(me, msg.data.channelId))) throw new NotFoundError('message', c.req.param('id'))
    const f = await s.feedback.give({
      messageId: msg.id,
      rating: body.rating as FeedbackRating,
      contactId: me,
      ...(typeof body.comment === 'string' && body.comment.trim() ? { comment: body.comment } : {}),
    })
    return c.json((await view(f)) satisfies Api.FeedbackItem, 201)
  })

  // The guard checks the session is readable (src/auth/guard.ts: GET /api/sessions/:id/*).
  app.get('/api/sessions/:id/feedback', async (c) => {
    const session = await s.sessions.get(c.req.param('id'))
    if (!session) throw new NotFoundError('session', c.req.param('id'))
    const out: Api.FeedbackItem[] = []
    for (const f of await s.feedback.forSession(session.id)) out.push(await view(f))
    return c.json(out)
  })

  app.get('/api/feedback/summary', async (c) => {
    if (principalOf(c).access !== 'admin') throw new DeniedError("only admins can see how people rate the employees' replies")
    const range = (c.req.query('range') || '7d') as Api.ActivityRange
    const hours = RANGE_HOURS[range]
    if (!hours) throw new ValidationError(`range must be one of ${Object.keys(RANGE_HOURS).join(', ')}`)
    const now = s.clock.now()
    const since = new Date(now - hours * 3_600_000).toISOString()
    const until = new Date(now).toISOString()
    const employees: Api.FeedbackEmployee[] = []
    for (const r of await s.feedback.summary(since, until)) {
      const name = (await s.directory.employees.get(r.employeeId))?.data.name ?? r.employeeId
      const rated = r.positive + r.negative
      employees.push({ ...r, name, satisfaction: rated ? r.positive / rated : null })
    }
    employees.sort(
      (a, b) => b.positive + b.negative + b.notes - (a.positive + a.negative + a.notes) || a.name.localeCompare(b.name),
    )
    return c.json({ range, since, until, employees } satisfies Api.FeedbackSummary)
  })

  return app
}
