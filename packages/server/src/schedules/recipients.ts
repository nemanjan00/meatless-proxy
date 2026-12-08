import { errorMessage, type Logger, silentLogger } from '@mp/core'
import { type ScheduledTask, type ScheduledTasks, scheduledTaskId } from '@mp/events'
import type { RecipientResolver } from '@mp/router'
import type { Sessions } from '@mp/sessions'

export interface ScheduledRecipientsOptions {
  sessions: Sessions
  /** The employee's full toolset now: what a task's session was given when it was made. */
  toolsetFor: (employeeId: string) => Promise<string[]>
  /**
   * The model of tasks that don't pin one (`TASK_DEFAULT_MODEL`), for employees without a model of their own.
   * Unset: the session's usual model.
   */
  defaultModel?: string
  /** The model set on the employee's record, which an unpinned task runs on ahead of `defaultModel`. */
  employeeModel?: (employeeId: string) => Promise<string | undefined>
  logger?: Logger
}

/**
 * A scheduled task's firing (`scheduled_task.fired`) goes to the session the task runs in, as a direct
 * delivery: trusted (a person or the employee itself set it up) and expected to act, in a continuing
 * run. A task in `fresh` mode gets a new fork of its session per firing. A task that was deleted gets
 * no delivery, and the scheduler's hook keeps the firing from falling back to the router.
 *
 * A session made for the task got the employee's full toolset then; at each firing it gets the tools added
 * since (a new integration tool, a newly connected server), so a daily task isn't stuck with the tools of the
 * day it was set up. Nothing is taken away. A note's session (one the task didn't make) is left as it is.
 *
 * Its session also runs on the task's model: the one the task pins, else none when the employee has a model of
 * its own (the runner uses that), else the deployment's task default, else none (the usual model). Set at each firing, before a fresh fork copies it, so a change applies from the next run.
 */
export function scheduledTaskRecipients(tasks: ScheduledTasks, opts?: ScheduledRecipientsOptions): RecipientResolver {
  const log = opts?.logger ?? silentLogger
  const topUp = async (sessionId: string, task: ScheduledTask) => {
    if (!opts) return
    const taskId = task.id
    try {
      const session = await opts.sessions.get(sessionId)
      if (!session || session.data.meta?.scheduledTaskId !== taskId) return
      const have = new Set(session.data.toolset)
      const add = (await opts.toolsetFor(task.data.employeeId)).filter((n) => !have.has(n))
      // Nothing set on the session when the employee has a model of its own: the runner applies it (src/session-model.ts).
      const model =
        task.data.model ??
        (opts.defaultModel && !(await opts.employeeModel?.(task.data.employeeId)) ? opts.defaultModel : undefined)
      const patch = {
        ...(add.length ? { toolset: [...session.data.toolset, ...add] } : {}),
        ...(session.data.model !== model ? { model } : {}),
      }
      if (Object.keys(patch).length) {
        await opts.sessions.update(sessionId, patch)
        if (add.length) log.info('scheduled task session got new tools', { taskId, sessionId, added: add })
        if ('model' in patch) log.info('scheduled task session model set', { taskId, sessionId, model: model ?? null })
      }
    } catch (err) {
      log.warn('scheduled task: could not bring its session up to date', { taskId, sessionId, err: errorMessage(err) })
    }
  }
  return async (event) => {
    const id = scheduledTaskId(event.data)
    if (!id) return []
    const task = await tasks.get(id)
    if (!task?.data.sessionId || task.data.employeeId !== event.data.employeeId) return []
    await topUp(task.data.sessionId, task)
    return [
      {
        sessionId: task.data.sessionId,
        reason: 'session_tag',
        expectedToAct: true,
        trusted: true,
        fork: task.data.kind === 'task' && task.data.sessionMode === 'fresh',
        mode: 'continuing',
      },
    ]
  }
}
