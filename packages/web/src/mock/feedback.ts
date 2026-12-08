import {
  type ActivityRange,
  type ApiRecord,
  ApiRequestError,
  type EmployeeData,
  type FeedbackApi,
  type FeedbackEmployee,
  type FeedbackItem,
  type FeedbackRating,
  type MessageData,
} from '@mp/api'
import { EMP, mockId } from './data.ts'

/** What the feedback mock borrows from the mock API. */
export interface MockFeedbackHelpers {
  delay<T>(v: T): Promise<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  iso(): string
  me: { id: string; name: string }
  react(messageId: string, emoji: string, on: boolean): Promise<unknown>
}

const HOUR = 3_600_000
const RANGE_HOURS: Record<ActivityRange, number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, '90d': 24 * 90 }
const EMOJI: Record<FeedbackRating, string> = { positive: '👍', negative: '👎', note: '📝' }

/** Feedback on employees' messages: what you give in chat, over a few made-up weeks of others'. */
export function createMockFeedbackApi(h: MockFeedbackHelpers): FeedbackApi {
  let n = 0
  const nextId = () => mockId('fbk', `F${++n}`)
  const now = Date.now()
  const seed: FeedbackItem[] = []
  const employees = Object.values(EMP)
  employees.forEach((employeeId, i) => {
    for (let k = 0; k < 24; k++) {
      const rating: FeedbackRating = k % (5 + i) === 0 ? 'negative' : k % 7 === 0 ? 'note' : 'positive'
      seed.push({
        id: nextId(),
        employeeId,
        rating,
        emoji: EMOJI[rating],
        source: k % 2 ? 'slack' : 'chat',
        message: { system: k % 2 ? 'slack' : 'mp', id: `m${i}-${k}` },
        at: new Date(now - (k * 7 + i) * HOUR).toISOString(),
      })
    }
  })
  const items: FeedbackItem[] = [...seed]

  return {
    async messageFeedback(messageId, body) {
      const m = h.get<MessageData>('message', messageId)
      if (!m) throw new ApiRequestError(404, 'not_found', 'message not found')
      if (m.data.author.type === 'person') throw new ApiRequestError(422, 'validation', "feedback is for an employee's messages")
      const item: FeedbackItem = {
        id: nextId(),
        employeeId:
          (m.data.sessionId ? h.get<{ employeeId: string }>('session', m.data.sessionId)?.data.employeeId : undefined) ??
          m.data.author.id,
        rating: body.rating,
        emoji: EMOJI[body.rating],
        source: 'chat',
        message: { system: 'mp', id: messageId },
        ...(m.data.sessionId ? { sessionId: m.data.sessionId } : {}),
        contactId: h.me.id,
        name: h.me.name,
        ...(body.comment ? { comment: body.comment } : {}),
        excerpt: m.data.text.slice(0, 200),
        at: h.iso(),
      }
      items.push(item)
      await h.react(messageId, EMOJI[body.rating], true)
      return h.delay(item)
    },
    sessionFeedback: (sessionId) => h.delay(items.filter((f) => f.sessionId === sessionId)),
    feedbackSummary(range = '7d') {
      const since = new Date(Date.now() - RANGE_HOURS[range] * HOUR).toISOString()
      const until = new Date().toISOString()
      const rows = new Map<string, FeedbackEmployee>()
      for (const f of items) {
        if (f.at < since) continue
        const name = h.get<EmployeeData>('employee', f.employeeId)?.data.name ?? f.employeeId
        const row = rows.get(f.employeeId) ?? {
          employeeId: f.employeeId,
          name,
          positive: 0,
          negative: 0,
          notes: 0,
          satisfaction: null,
        }
        if (f.rating === 'positive') row.positive++
        else if (f.rating === 'negative') row.negative++
        else row.notes++
        rows.set(f.employeeId, row)
      }
      const employees = [...rows.values()].map((r) => ({
        ...r,
        satisfaction: r.positive + r.negative ? r.positive / (r.positive + r.negative) : null,
      }))
      return h.delay({ range, since, until, employees })
    },
  }
}
