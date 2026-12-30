import { errorMessage, isMpError, type Json } from '@mp/core'
import type { WorkerHandle } from '@mp/queue'
import type { RouteResult } from '@mp/router'
import { dependencyOf, startAlerts } from './alerts.ts'
import { deployOnPushEvent, wireAutoDeploy } from './apps/autodeploy.ts'
import { wireAppConfig } from './apps/config.ts'
import { wireAppMaintainers } from './apps/maintainers.ts'
import { wireBudgetAlerts } from './budget-alerts.ts'
import { asEmployee } from './git-store.ts'
import { wireMcpAlerts } from './mcp-servers/index.ts'
import { startScheduler } from './scheduler.ts'
import { startHousekeeping } from './housekeeping/index.ts'
import { startAttachmentCleanup } from './attachments.ts'
import { startTmpSweeper } from './files-tmp.ts'
import { startSkillTreeKeeper } from './skill-tree.ts'
import { startDescribeWorker } from './image-descriptions.ts'
import { QUEUES, activeJobs, enqueueEvent } from './queues.ts'
import type { Services } from './services.ts'

/** What routing did with an event, stored on the event record (`data.routing`) for lineage and the UI. */
export interface StoredRouting {
  at: string
  deliveries: {
    sessionId: string
    reason: string
    expectedToAct: boolean
    trusted: boolean
    fork: boolean
    triggerId?: string
    subscriptionId?: string
    outcome: { type: string; sessionId: string; runId?: string; inboxId?: string; reason?: string }
  }[]
  triggerIds: string[]
  subscriptionIds: string[]
}

export function toStoredRouting(res: RouteResult, at: string): StoredRouting {
  const deliveries = res.deliveries.map((d) => ({
    sessionId: d.sessionId,
    reason: d.reason,
    expectedToAct: d.expectedToAct,
    trusted: d.trusted,
    fork: d.fork,
    ...(d.triggerId ? { triggerId: d.triggerId } : {}),
    ...(d.subscriptionId ? { subscriptionId: d.subscriptionId } : {}),
    outcome: {
      type: d.outcome.type,
      sessionId: d.outcome.sessionId,
      ...('runId' in d.outcome ? { runId: d.outcome.runId } : {}),
      ...('inboxId' in d.outcome ? { inboxId: d.outcome.inboxId } : {}),
      ...('reason' in d.outcome ? { reason: d.outcome.reason } : {}),
    },
  }))
  return {
    at,
    deliveries,
    triggerIds: [...new Set(deliveries.flatMap((d) => (d.triggerId ? [d.triggerId] : [])))],
    subscriptionIds: [...new Set(deliveries.flatMap((d) => (d.subscriptionId ? [d.subscriptionId] : [])))],
  }
}

/** Records the feedback an event carries (src/feedback), before it is routed. Never fails routing: errors are logged. */
async function recordFeedback(s: Services, eventId: string) {
  try {
    const event = await s.rawEvents.get(eventId)
    if (!event || event.data.routed) return null
    return await s.feedback.fromEvent(event)
  } catch (err) {
    s.logger.warn('feedback: could not record', { eventId, err: errorMessage(err) })
    return null
  }
}

/** A push the git host reported deploys the apps that deploy on push from that branch. Never fails routing. */
export async function deployOnPushOf(s: Services, eventId: string) {
  try {
    const event = await s.rawEvents.get(eventId)
    if (event?.data.type === 'push' && !event.data.routed) await deployOnPushEvent(s, event)
  } catch (err) {
    s.logger.warn('deploy on push: could not check an event', { eventId, err: errorMessage(err) })
  }
}

/** Routes an event and stores the result on it. */
export async function routeEvent(s: Services, eventId: string): Promise<RouteResult> {
  const feedback = await recordFeedback(s, eventId)
  const res = await s.router.route(eventId)
  // Feedback on a message reaches the session that wrote it, as information (a noted event, no model call), also
  // when routing didn't take it there: a Slack reaction's subject is the message, not the thread the session follows.
  if (
    feedback?.data.sessionId &&
    feedback.data.eventId === eventId &&
    !res.deliveries.some((d) => d.sessionId === feedback.data.sessionId)
  ) {
    try {
      const event = await s.rawEvents.require(eventId)
      const delivery = {
        sessionId: feedback.data.sessionId,
        reason: 'subscription' as const,
        expectedToAct: false,
        trusted: false,
        fork: false,
        priority: 1,
      }
      res.deliveries.push({ ...delivery, outcome: await s.router.deliver(event, delivery) })
    } catch (err) {
      s.logger.warn('feedback: could not tell the session', {
        eventId,
        sessionId: feedback.data.sessionId,
        err: errorMessage(err),
      })
    }
  }
  const event = await s.rawEvents.get(eventId)
  if (event && !event.data.routing) {
    await s.records.update('event', eventId, { routing: toStoredRouting(res, s.clock.iso()) as unknown as Json })
  }
  return res
}

export interface Workers {
  /** Stops taking jobs and waits (up to `timeoutMs`) for the jobs in progress. */
  stop(timeoutMs?: number): Promise<void>
}

/** Starts the queue consumers: `events` (routing, one at a time, in order) and `runs` (execution). */
export function startWorkers(s: Services): Workers {
  const log = s.logger.child({ component: 'workers' })
  const handles: WorkerHandle[] = []
  const alerts = s.config.ALERTS_ENABLED ? startAlerts(s) : null
  handles.push(startScheduler(s), ...(alerts ? [alerts] : []))
  handles.push(startAttachmentCleanup(s.attachments, log))
  handles.push(startTmpSweeper(s))
  // The skill tree under /skills, rebuilt from the records (src/skill-tree.ts).
  handles.push(startSkillTreeKeeper(s))
  // Dreaming and the review (src/housekeeping): the tick runs even when both are off, for runs started by hand.
  handles.push(startHousekeeping(s))
  handles.push(startDescribeWorker(s.queue, s.attachments, s.describer, log))
  // Employees that leave come off the apps they maintained; the owners hear of it (src/apps/maintainers.ts).
  const offApps = wireAppMaintainers(s, alerts)
  handles.push({ close: async () => offApps() })
  // Deploy on push: employees' pushes deploy apps, and each deploy on push is reported (src/apps/autodeploy.ts).
  const offAuto = wireAutoDeploy(s, alerts)
  handles.push({ close: async () => offAuto() })
  // Secret config vars an employee set wait for the app's owner, who is tagged (src/apps/config.ts).
  const offConfig = wireAppConfig(s, alerts)
  handles.push({ close: async () => offConfig() })
  // A runtime MCP server that needs a new sign-in is an alert too (src/mcp-servers/alerts.ts).
  if (alerts) {
    const off = wireMcpAlerts(s, alerts)
    // Budgets at their warning share, and used up (src/budget-alerts.ts).
    const offBudgets = wireBudgetAlerts(s, alerts)
    handles.push({
      close: async () => {
        off()
        offBudgets()
      },
    })
  }
  handles.push(
    s.queue.process<{ eventId: string }>(
      QUEUES.events,
      async (job) => {
        await deployOnPushOf(s, job.data.eventId)
        await routeEvent(s, job.data.eventId)
      },
      { concurrency: 1 },
    ),
  )
  handles.push(
    s.queue.process<{ runId: string; timer?: boolean }>(
      QUEUES.runs,
      async (job) => {
        const runId = job.data.runId
        const key = `${QUEUES.runs}:${runId}`
        activeJobs.add(key)
        try {
          const run = await s.sessions.getRun(runId)
          const outcome = await asEmployee(run?.data.employeeId, () =>
            s.runner.execute(runId, { timer: job.data.timer === true }),
          )
          log.debug('run job done', { runId, attempt: job.attempt, outcome: outcome.status })
        } catch (err) {
          // The deep health check's model state (src/health.ts).
          if (isMpError(err, 'unavailable') && dependencyOf(err) === 'model provider') s.health.noteModel(false)
          await alerts?.reportUnavailable(runId, err)
          // The last attempt: pause the run with the reason instead of leaving it "running" with nobody on it.
          if (job.attempt >= s.config.RUN_ATTEMPTS) {
            await s.sessions
              .transition(runId, 'running', 'paused', {
                pauseReason: `a dependency stayed unavailable after ${job.attempt} attempts: ${errorMessage(err).slice(0, 300)}. Resume to try again.`,
              })
              .catch((e) => log.warn('could not pause a run after its last attempt', { runId, err: errorMessage(e) }))
          }
          throw err
        } finally {
          activeJobs.delete(key)
        }
      },
      { concurrency: s.config.RUN_CONCURRENCY },
    ),
  )
  return {
    async stop(timeoutMs = 30_000) {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<'timeout'>((r) => {
        timer = setTimeout(() => r('timeout'), timeoutMs)
      })
      const done = Promise.all(handles.map((h) => h.close())).then(() => 'done' as const)
      const r = await Promise.race([done, timeout])
      clearTimeout(timer)
      if (r === 'timeout') log.warn('jobs still running at shutdown; they resume from their journal on the next start')
    },
  }
}

/**
 * Rebuilds the queues from the database (docs/execution.md#storage-and-processes):
 * every event not routed yet, every queued or running run, and every suspended
 * run whose wait is satisfied or has a timer. Duplicate jobs are harmless.
 */
export async function recoverQueues(s: Services): Promise<{ events: number; runs: number; timers: number }> {
  const out = { events: 0, runs: 0, timers: 0 }
  for (const e of await s.rawEvents.query({ routed: false, limit: 100_000 })) {
    await enqueueEvent(s.queue, e.id)
    out.events++
  }
  for (const r of await s.sessions.runs({ state: ['queued', 'running'] })) {
    await s.runner.enqueue(r.id, { priority: r.data.priority })
    out.runs++
  }
  for (const r of await s.sessions.runs({ state: 'suspended' })) {
    try {
      if (await s.runner.wake(r.id)) {
        out.runs++
        continue
      }
    } catch (err) {
      if (!isMpError(err, 'conflict')) s.logger.warn('could not wake run', { runId: r.id, err: errorMessage(err) })
    }
    const w = r.data.wait
    const at = w?.type === 'timer' ? w.until : w?.timeoutAt
    if (at) {
      await s.runner.enqueue(r.id, {
        delayMs: Math.max(0, Date.parse(at) - s.clock.now()),
        priority: r.data.priority,
        timer: true,
      })
      out.timers++
    }
  }
  return out
}
