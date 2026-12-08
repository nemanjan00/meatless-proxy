import type { Scenario } from '../types.ts'
import { answerWhereAsked, learnsNewcomer, teasingFeedback, toolNames } from './chat.ts'
import {
  dmOneAnswer,
  midWorkMessage,
  noReplyForOthers,
  oneSessionPerThread,
  requesterBySlackId,
  watchedChannel,
} from './slack.ts'
import { docsGate } from './work.ts'

export {
  answerWhereAsked,
  dmOneAnswer,
  docsGate,
  learnsNewcomer,
  midWorkMessage,
  noReplyForOthers,
  oneSessionPerThread,
  requesterBySlackId,
  teasingFeedback,
  toolNames,
  watchedChannel,
}
export { seedLocalRepo } from './work.ts'
export * from './helpers.ts'

/**
 * The regression suite: one scenario per class of behaviour that failed live, run against the real model
 * before a deploy (`npm run evals`, and the `evals` CI job). See packages/evals/README.md#regression-suite.
 */
export const REGRESSIONS: Scenario[] = [
  noReplyForOthers,
  midWorkMessage,
  teasingFeedback,
  toolNames,
  docsGate,
  requesterBySlackId,
  dmOneAnswer,
  answerWhereAsked,
  oneSessionPerThread,
  watchedChannel,
  learnsNewcomer,
]
