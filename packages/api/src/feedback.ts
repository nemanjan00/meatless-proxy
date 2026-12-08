import type { ActivityRange } from './activity.ts'

/** 👍, 👎, or saved as a note. */
export type FeedbackRating = 'positive' | 'negative' | 'note'

/** A person's explicit feedback on one of an employee's messages (docs/spec.md#feedback-on-replies). */
export interface FeedbackItem {
  id: string
  employeeId: string
  rating: FeedbackRating
  emoji?: string
  /** `chat` (harness chat) or the integration, e.g. `slack`. */
  source: string
  /** A chat message id (system `mp`), or `<channel>/<ts>` (slack). */
  message: { system: string; id: string }
  /** The thread, as a subject key (`mp:<thread id>`, `slack:<channel>/<ts>`). */
  thread?: string
  sessionId?: string
  runId?: string
  contactId?: string
  /** The person's name, when they have a contact. */
  name?: string
  comment?: string
  excerpt?: string
  /** The memory the feedback became (a 👎 with words, a saved note). */
  memoryId?: string
  at: string
}

/** One employee's feedback over a period. */
export interface FeedbackEmployee {
  employeeId: string
  name: string
  positive: number
  negative: number
  notes: number
  /** 👍 / (👍 + 👎), or null without either. */
  satisfaction: number | null
}

export interface FeedbackSummary {
  range: ActivityRange
  since: string
  until: string
  employees: FeedbackEmployee[]
}

/** The routes of this section (merged into `ROUTES`). */
export const FEEDBACK_ROUTES = {
  messageFeedback: ['POST', '/api/chat/messages/:id/feedback'],
  sessionFeedback: ['GET', '/api/sessions/:id/feedback'],
  feedbackSummary: ['GET', '/api/feedback/summary'],
} as const

/** The client methods of this section (part of `ApiClient`). */
export interface FeedbackApi {
  /**
   * `POST /api/chat/messages/:id/feedback` body `{ rating, comment? }` → the feedback. On an employee's message only:
   * 👍, 👎 (a comment is posted as your reply in the thread and kept as a note about you) or `note` (saved as a note).
   */
  messageFeedback(messageId: string, body: { rating: FeedbackRating; comment?: string }): Promise<FeedbackItem>
  /** `GET /api/sessions/:id/feedback` → the feedback on the session's messages, oldest first. */
  sessionFeedback(sessionId: string): Promise<FeedbackItem[]>
  /** `GET /api/feedback/summary?range=24h|7d|30d|90d` → feedback per employee over the period. Admins. */
  feedbackSummary(range?: ActivityRange): Promise<FeedbackSummary>
}

type Call = <T>(
  route: keyof typeof FEEDBACK_ROUTES,
  params?: Record<string, string>,
  query?: Record<string, string | number | boolean | undefined | null>,
  body?: unknown,
) => Promise<T>

/** The `FeedbackApi` half of `createApiClient`. */
export function feedbackMethods(call: Call): FeedbackApi {
  return {
    messageFeedback: (messageId, body) => call('messageFeedback', { id: messageId }, undefined, body),
    sessionFeedback: (sessionId) => call('sessionFeedback', { id: sessionId }),
    feedbackSummary: (range) => call('feedbackSummary', undefined, range ? { range } : undefined),
  }
}
