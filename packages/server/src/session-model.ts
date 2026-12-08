import type * as Api from '@mp/api'
import type { Session } from '@mp/sessions'
import { ASSISTANT_ROLE } from './assistant/constants.ts'

export interface SessionModelOptions {
  /** `ROUTER_MODEL`: router contexts' model when set. */
  routerModel?: string | undefined
  /** `ASSISTANT_MODEL`: the dashboard assistant's model when set. */
  assistantModel?: string | undefined
  /** The model set on an employee's record (Settings → Employees), if any. */
  employeeModel: (employeeId: string) => Promise<string | undefined>
  /** The deployment's default (`MODEL`, or the model client's default). */
  defaultModel: () => string
}

/**
 * The model a session's runs call, and where it comes from (docs/spec.md#model-calls), first that applies:
 *
 * 1. the session's own `model` (a pin: a scheduled task's, an override set on the session, a fork's copy of one);
 * 2. for a router context, `ROUTER_MODEL` when set (routing is the deployment's call, not the employee's);
 *    for the dashboard assistant, `ASSISTANT_MODEL` when set (it is no employee);
 * 3. the employee's model, from its record (routers included when `ROUTER_MODEL` is unset);
 * 4. the deployment default (`MODEL`).
 *
 * The employee's model is read when a run calls the model, so a change applies from the next call.
 */
export function sessionModelResolver(opts: SessionModelOptions): (session: Session) => Promise<Api.SessionModel> {
  return async (session) => {
    if (session.data.model) return { name: session.data.model, source: 'session' }
    const role = session.data.meta?.role
    if (role === 'router' && opts.routerModel) return { name: opts.routerModel, source: 'router' }
    if (role === ASSISTANT_ROLE) {
      return opts.assistantModel
        ? { name: opts.assistantModel, source: 'assistant' }
        : { name: opts.defaultModel(), source: 'default' }
    }
    const own = await opts.employeeModel(session.data.employeeId)
    if (own) return { name: own, source: 'employee' }
    return { name: opts.defaultModel(), source: 'default' }
  }
}
