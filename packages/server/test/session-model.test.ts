import type { Session } from '@mp/sessions'
import { describe, expect, it } from 'vitest'
import { ASSISTANT_ROLE } from '../src/assistant/constants.ts'
import { sessionModelResolver } from '../src/session-model.ts'

const session = (data: { model?: string; role?: string; employeeId?: string }): Session =>
  ({
    id: 'ses_test',
    data: {
      employeeId: data.employeeId ?? 'emp_ana',
      ...(data.model ? { model: data.model } : {}),
      ...(data.role ? { meta: { role: data.role } } : {}),
    },
  }) as unknown as Session

const resolver = (o: { router?: string; assistant?: string; employees?: Record<string, string> } = {}) => {
  const asked: string[] = []
  const resolve = sessionModelResolver({
    routerModel: o.router,
    assistantModel: o.assistant,
    employeeModel: async (id) => {
      asked.push(id)
      return o.employees?.[id]
    },
    defaultModel: () => 'deployment-model',
  })
  return { resolve, asked }
}

describe("a session's model", () => {
  it("is the session's pin first, over the employee's model and ROUTER_MODEL", async () => {
    const { resolve, asked } = resolver({ router: 'router-model', employees: { emp_ana: 'ana-model' } })
    expect(await resolve(session({ model: 'pinned' }))).toEqual({ name: 'pinned', source: 'session' })
    expect(await resolve(session({ model: 'pinned', role: 'router' }))).toEqual({ name: 'pinned', source: 'session' })
    expect(asked).toEqual([])
  })

  it("is the employee's model when the session pins none", async () => {
    const { resolve } = resolver({ employees: { emp_ana: 'ana-model' } })
    expect(await resolve(session({}))).toEqual({ name: 'ana-model', source: 'employee' })
    expect(await resolve(session({ employeeId: 'emp_bo' }))).toEqual({ name: 'deployment-model', source: 'default' })
  })

  it('is the deployment default without a pin or an employee model', async () => {
    const { resolve } = resolver()
    expect(await resolve(session({}))).toEqual({ name: 'deployment-model', source: 'default' })
  })

  it("runs a router context on ROUTER_MODEL when set, else on the employee's model, else the default", async () => {
    const withRouter = resolver({ router: 'router-model', employees: { emp_ana: 'ana-model' } })
    expect(await withRouter.resolve(session({ role: 'router' }))).toEqual({ name: 'router-model', source: 'router' })
    expect(withRouter.asked).toEqual([])
    // The work a router starts (and a fork of a router context) has no router role: the employee's model.
    expect(await withRouter.resolve(session({}))).toEqual({ name: 'ana-model', source: 'employee' })
    const without = resolver({ employees: { emp_ana: 'ana-model' } })
    expect(await without.resolve(session({ role: 'router' }))).toEqual({ name: 'ana-model', source: 'employee' })
    expect(await resolver().resolve(session({ role: 'router' }))).toEqual({ name: 'deployment-model', source: 'default' })
  })

  it('runs the dashboard assistant on ASSISTANT_MODEL, else the default, never an employee model', async () => {
    const employees = { asst: 'some-model' }
    const on = resolver({ assistant: 'assistant-model', employees })
    expect(await on.resolve(session({ role: ASSISTANT_ROLE, employeeId: 'asst' }))).toEqual({
      name: 'assistant-model',
      source: 'assistant',
    })
    const off = resolver({ employees })
    expect(await off.resolve(session({ role: ASSISTANT_ROLE, employeeId: 'asst' }))).toEqual({
      name: 'deployment-model',
      source: 'default',
    })
    expect(off.asked).toEqual([])
  })

  it('reads the employee at each call, so a change applies from the next one', async () => {
    const employees: Record<string, string> = {}
    const { resolve } = resolver({ employees })
    expect((await resolve(session({}))).name).toBe('deployment-model')
    employees.emp_ana = 'new-model'
    expect((await resolve(session({}))).name).toBe('new-model')
  })
})
