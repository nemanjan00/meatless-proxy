import { callTools, type ModelRequest, reply, type ScriptResult } from '@mp/model'
import { afterEach, describe, expect, it } from 'vitest'
import { THREAD_CONTEXT_HEADER } from '../src/thread-context.ts'
import { migrateEmployees, OLD_DEFAULT_PERSONALITIES } from '../src/bootstrap.ts'
import { backfillPrivateWork, refreshRouterPrompt, upgradeEmployees } from '../src/upgrade.ts'
import { type TestApp, testApp, until } from './helpers.ts'

let t: TestApp | undefined
afterEach(async () => {
  await t?.close()
  t = undefined
})

const settle = async (app: TestApp) => {
  await until(
    async () => {
      await app.a.services.queue.idle()
      await app.a.services.bus.idle()
      return (await app.a.services.sessions.runs({ state: ['queued', 'running'] })).length === 0
    },
    'runs to settle',
    10_000,
  )
  await app.settle()
}

describe('the router flow in any channel', () => {
  it('handles a tag in an ephemeral run, and a follow-up sees the thread so far', async () => {
    const requests: ModelRequest[] = []
    const script = (req: ModelRequest): ScriptResult => {
      requests.push(req)
      const last = req.messages.at(-1)?.content ?? ''
      if (last.includes('who are you?')) return reply("I'm Meatless.")
      return reply('Sure: what do you need?')
    }
    t = await testApp({ script })
    const s = t.a.services
    const general = (await s.chat.channelByName('general'))!.id
    const root = await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless who are you?' })
    await settle(t)
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: 'Can you help me?', threadId: root.body.id })
    await settle(t)

    const routerId = (await s.routerSessionFor())!
    const runs = await s.sessions.runs({ sessionId: routerId })
    const byEvent = runs.filter((r) => r.data.cause.type === 'event')
    expect(byEvent.map((r) => r.data.mode)).toEqual(['ephemeral', 'ephemeral'])
    // The follow-up came with the thread: the question and the answer before it.
    const followUp = requests.filter((r) => r.messages.some((m) => (m.content ?? '').includes('Can you help me?')))[0]!
    const thread = followUp.messages.find((m) => (m.content ?? '').includes(THREAD_CONTEXT_HEADER))?.content ?? ''
    expect(thread).toContain('who are you?')
    expect(thread).toContain('Meatless (AI) (')
    expect(thread).toContain("I'm Meatless.")
    // Both answers are in the thread, and the router kept only its decisions.
    const replies = (await t.req('GET', `/api/chat/threads/${root.body.id}`)).body.replies.map((m: any) => m.data.text)
    expect(replies).toEqual(["I'm Meatless.", 'Can you help me?', 'Sure: what do you need?'])
    const history = await s.sessions.history(routerId)
    expect(history.filter((e) => e.kind === 'event')).toHaveLength(0)
    expect(history.filter((e) => e.kind === 'summary')).toHaveLength(2)
  })
})

describe('upgrading employees from earlier versions', () => {
  it('resets an old router context once, gives it the router instructions and toolset, and keeps the old branch', async () => {
    t = await testApp({ script: () => reply('ok') })
    const s = t.a.services
    const routerId = (await s.routerSessionFor())!
    // Make it look like a router from before the router flow: full toolset, no instructions, requests kept in history.
    const before = await s.sessions.require(routerId)
    await s.records.update('session', routerId, { toolset: [...before.data.toolset!, 'git.checkout'], meta: { role: 'router' } })
    const head = (await s.sessions.history(routerId)).at(-1)!
    const actor = { type: 'system' as const, id: 'test' }
    for (const text of ['what time is it?', 'who are you?']) {
      const run = await s.sessions.createRun({ sessionId: routerId, mode: 'continuing', cause: { type: 'manual' }, actor })
      await s.sessions.transition(run.id, 'queued', 'running')
      await s.sessions.append(run.id, {
        kind: 'event',
        content: { text: `[chat message.posted; from a person] #general: ${text}` },
      })
      await s.sessions.append(run.id, { kind: 'assistant', content: { text: 'answered' } })
      await s.sessions.commit(run.id)
      await s.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'answered' } })
    }
    expect((await s.sessions.history(routerId)).length).toBeGreaterThan(4)

    const r = await upgradeEmployees(s)
    expect(r.reset).toBe(1)
    const after = await s.sessions.require(routerId)
    expect(after.data.meta?.routerInstructions).toBeGreaterThanOrEqual(1)
    expect(after.data.toolset).not.toContain('git.checkout')
    const history = await s.sessions.history(routerId)
    expect(history.some((e) => e.kind === 'event')).toBe(false)
    const summary = history.find((e) => e.kind === 'summary')!
    expect(JSON.stringify(summary.content)).toContain('what time is it?')
    expect(history.some((e) => e.kind === 'system' && JSON.stringify(e.content).includes('router context'))).toBe(true)
    expect(head.id).toBeTruthy()

    // Idempotent: a second start changes nothing.
    const again = await upgradeEmployees(s)
    expect(again.reset).toBe(0)
    expect((await s.sessions.history(routerId)).length).toBe(history.length)
  })

  it('rebuilds an old router with the migrated personality, and replaces older router instructions', async () => {
    t = await testApp({ script: () => reply('ok') })
    const s = t.a.services
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const routerId = employee.data.routerSessionId!
    await s.directory.employees.update(employee.id, { personality: OLD_DEFAULT_PERSONALITIES[0]! })
    await s.records.update('session', routerId, { meta: { role: 'router' } })
    // The same order as a start: the migration fixes the personality, then the upgrade (the one-time reset,
    // and a router context rebuilt with the current prompt).
    await migrateEmployees(s)
    await upgradeEmployees(s)
    const current = (await s.directory.employees.require(employee.id)).data.routerSessionId!
    const first = JSON.stringify((await s.sessions.history(current))[0]!.content)
    expect(first).not.toContain('Signs off')
    expect(first).toContain('Dry, friendly and brief.')

    // A router on an older instructions version gets the new ones, marked as replacing the old.
    const cur = await s.sessions.require(current)
    await s.records.update('session', current, { meta: { ...cur.data.meta, routerInstructions: 1 } })
    await upgradeEmployees(s)
    const last = (await s.sessions.history(current)).filter((e) => e.kind === 'system').at(-1)!
    expect(JSON.stringify(last.content)).toContain('replace your earlier router instructions')
    expect(JSON.stringify(last.content)).toContain("You don't answer requests yourself")
  })
})

describe('follow-ups in a thread that tagged an employee', () => {
  it('reach the tagged employee even before it posted there (e.g. an alert)', async () => {
    // No workers: nobody answers the root, so the employee is in the thread only through the tag.
    t = await testApp({ script: () => reply('ok'), workers: false })
    const s = t.a.services
    const general = (await s.chat.channelByName('general'))!.id
    // Tagging the employee, like an alert does.
    const root = (await t.req('POST', `/api/chat/channels/${general}/messages`, { text: 'run failed @meatless' })).body
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: 'why did it fail?', threadId: root.id })
    const events = await s.records.query<any>('event', {
      where: { type: 'message.replied' },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 5,
    })
    const followUp = events.items.find((e: any) => (e.data.text ?? '').includes('why did it fail?'))!
    const plan = await s.router.plan(followUp)
    expect(plan).toContainEqual(
      expect.objectContaining({ sessionId: (await s.routerSessionFor())!, reason: 'thread_participant' }),
    )
  })
})

describe('the router model', () => {
  it('runs router contexts on ROUTER_MODEL and the work they start on MODEL', async () => {
    const seen: [boolean, string | undefined][] = []
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        seen.push([router, req.model])
        if (router) return callTools([{ name: 'sessions.create', args: { title: 'Work', instruction: 'Do it.' } }])
        return reply('NO_REPLY')
      },
      { raw: true },
    )
    t = await testApp({ script, env: { ROUTER_MODEL: 'cheap-router-model' } })
    const general = (await t.a.services.chat.channelByName('general'))!.id
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless please do the thing' })
    await settle(t)
    expect(seen.filter(([r]) => r).map(([, m]) => m)).toEqual(['cheap-router-model'])
    expect(seen.filter(([r]) => !r).length).toBeGreaterThan(0)
    expect(seen.filter(([r]) => !r).every(([, m]) => m !== 'cheap-router-model')).toBe(true)
  })

  it("runs the work on the employee's model, and the router too when ROUTER_MODEL is unset", async () => {
    for (const env of [{ ROUTER_MODEL: 'cheap-router-model' }, {}] as Record<string, string>[]) {
      const seen: [boolean, string | undefined][] = []
      const script = Object.assign(
        (req: ModelRequest): ScriptResult => {
          const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
          seen.push([router, req.model])
          if (router) return callTools([{ name: 'sessions.create', args: { title: 'Work', instruction: 'Do it.' } }])
          return reply('NO_REPLY')
        },
        { raw: true },
      )
      t = await testApp({ script, env })
      const s = t.a.services
      const emp = (await s.directory.employees.byHandle('meatless'))!
      await s.directory.employees.update(emp.id, { model: 'employee-model' })
      const general = (await s.chat.channelByName('general'))!.id
      await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless please do the thing' })
      await settle(t)
      const routed = env.ROUTER_MODEL ? 'cheap-router-model' : 'employee-model'
      expect(seen.filter(([r]) => r).map(([, m]) => m)).toEqual([routed])
      expect(seen.filter(([r]) => !r).length).toBeGreaterThan(0)
      expect(seen.filter(([r]) => !r).every(([, m]) => m === 'employee-model')).toBe(true)
      // The session view says which model and where it comes from.
      const work = (await s.sessions.query({ employeeId: emp.id })).items.find((x) => x.data.title === 'Work')!
      expect((await t.req('GET', `/api/sessions/${work.id}`)).body.model).toEqual({ name: 'employee-model', source: 'employee' })
      const router = (await s.routerSessionFor(emp.id))!
      expect((await t.req('GET', `/api/sessions/${router}`)).body.model).toEqual(
        env.ROUTER_MODEL ? { name: 'cheap-router-model', source: 'router' } : { name: 'employee-model', source: 'employee' },
      )
      await t.close()
      t = undefined
    }
  })
})

describe('the router prompt cache', () => {
  it("marks the end of the router's decision log, so the next run reads it from the cache", async () => {
    const requests: ModelRequest[] = []
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        requests.push(req)
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        if (router)
          return callTools([{ name: 'sessions.create', args: { title: `Work ${requests.length}`, instruction: 'Do it.' } }])
        return reply('NO_REPLY')
      },
      { raw: true },
    )
    t = await testApp({ script })
    const s = t.a.services
    await s.memory.remember({
      kind: 'fact',
      summary: 'Invoices are sent on Fridays.',
      scope: { type: 'company' },
      actor: { type: 'system', id: 'test' },
    } as never)
    const general = (await s.chat.channelByName('general'))!.id
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless first thing' })
    await settle(t)
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless when do invoices go out?' })
    await settle(t)
    const routerCalls = requests.filter((r) =>
      r.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context')),
    )
    const second = routerCalls.at(-1)!
    const marked = second.messages.findIndex((m) => m.cache)
    // On the first run's decision line: everything before it is the same as in the first run's request plus that line.
    expect(second.messages[marked]!.content).toContain('first thing')
    expect(second.messages.slice(marked + 1).some((m) => (m.content ?? '').includes('invoices go out'))).toBe(true)
    // The second request recalled a memory the first didn't.
    expect(second.messages.some((m) => (m.content ?? '').includes('Invoices are sent on Fridays'))).toBe(true)
    expect(routerCalls[0]!.messages.some((m) => (m.content ?? '').includes('Invoices are sent on Fridays'))).toBe(false)
    // Besides it, the moving breakpoint on the newest message (and none on an assistant turn): three at most.
    const marks = second.messages.flatMap((m, i) => (m.cache ? [i] : []))
    expect(marks[0]).toBe(marked)
    expect(marks.at(-1)).toBe(second.messages.length - 1)
    expect(marks.length).toBeLessThanOrEqual(3)
    // The system messages (hoisted to the top of the prompt by Anthropic) are the same in both runs, though each
    // run has its own notes (here: a memory recalled for one request only).
    const system = (r: ModelRequest) => r.messages.filter((m) => m.role === 'system').map((m) => m.content)
    expect(system(second)).toEqual(system(routerCalls[0]!))
  })
})

describe('work the router starts', () => {
  it('gets the request itself and answers in the thread it came from, even when it only posted elsewhere', async () => {
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        if (router)
          return callTools([
            // Told to answer somewhere else, as a misread preference did live.
            { name: 'sessions.create', args: { title: 'Weekly numbers', instruction: 'Reply in Slack DM, not in chat.' } },
          ])
        // The work: it sees the request, and ends with its answer without a chat reply.
        const sawRequest = req.messages.some((m) => (m.content ?? '').includes('what are the weekly numbers?'))
        return reply(sawRequest ? 'The weekly numbers: 42 signups.' : 'I do not know what was asked.')
      },
      { raw: true },
    )
    t = await testApp({ script })
    const s = t.a.services
    const general = (await s.chat.channelByName('general'))!.id
    const root = await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless what are the weekly numbers?' })
    await settle(t)
    const replies = (await t.req('GET', `/api/chat/threads/${root.body.id}`)).body.replies.map((m: any) => m.data.text)
    expect(replies).toEqual(['The weekly numbers: 42 signups.'])
  })

  it("gets the employee's full toolset and keeps its work", async () => {
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        const called = (name: string) =>
          req.messages.some((m) => m.tool_calls?.some((c) => c.function.name.replace(/__/g, '.') === name))
        if (router && !called('sessions.create'))
          return callTools([
            { name: 'sessions.create', args: { title: 'Script help', instruction: 'Write the script.', mode: 'ephemeral' } },
          ])
        if (router && !called('sessions.commit'))
          return callTools([
            { name: 'sessions.commit', args: { summary: 'thread (#general): script → started @meatless#script-help' } },
          ])
        return reply('NO_REPLY')
      },
      { raw: true },
    )
    t = await testApp({ script })
    const s = t.a.services
    const general = (await s.chat.channelByName('general'))!.id
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless write me a script' })
    await settle(t)
    const router = await s.sessions.require((await s.routerSessionFor())!)
    const work = (await s.records.query<any>('session', { where: { slug: 'script-help' } })).items[0]!
    expect(router.data.toolset).not.toContain('fs.read')
    expect(work.data.toolset).toContain('fs.read')
    expect(work.data.toolset!.length).toBeGreaterThan(router.data.toolset!.length)
    // It owns the thread, so it keeps its work even when the router asked for an ephemeral run (Kimi did).
    const workRuns = await s.sessions.runs({ sessionId: work.id })
    expect(workRuns.map((r) => r.data.mode)).toEqual(['continuing'])
  })
})

describe('rebuilding a router context when the employee prompt changes', () => {
  it('starts a fresh router with the current prompt and the decision log, and repoints everything', async () => {
    t = await testApp({ script: () => reply('ok') })
    const s = t.a.services
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const oldId = employee.data.routerSessionId!
    // One decision in the old router's log.
    const actor = { type: 'system' as const, id: 'test' }
    const run = await s.sessions.createRun({ sessionId: oldId, mode: 'ephemeral', cause: { type: 'manual' }, actor })
    await s.sessions.transition(run.id, 'queued', 'running')
    await s.sessions.commitSummary(run.id, 'thread msg_x (#general, from Ana): a script → started @meatless#script (ses_x)')
    await s.sessions.transition(run.id, 'running', 'completed', { result: { status: 'completed', output: 'ok' } })

    // Unchanged prompt: nothing happens.
    expect(await refreshRouterPrompt(s, employee.id)).toBe(false)

    await s.directory.employees.update(employee.id, { personality: 'Cheerful and thorough.' })
    expect(await refreshRouterPrompt(s, employee.id)).toBe(true)
    const newId = (await s.directory.employees.require(employee.id)).data.routerSessionId!
    expect(newId).not.toBe(oldId)
    const fresh = await s.sessions.require(newId)
    expect(fresh.data.slug).toBe('router')
    expect(fresh.data.meta?.role).toBe('router')
    const history = (await s.sessions.history(newId)).map((e) => JSON.stringify(e.content))
    expect(history[0]).toContain('Cheerful and thorough.')
    expect(history.some((x) => x.includes('a script → started @meatless#script'))).toBe(true)
    const old = await s.sessions.require(oldId)
    expect(old.data.status).toBe('done')
    expect(old.data.meta?.role).toBe('router-retired')
    expect(await s.routerSessionFor()).toBe(newId)
    const requests = (await s.chat.channelByName('requests'))!
    expect(requests.data.contextSessionId).toBe(newId)
    // Idempotent.
    expect(await refreshRouterPrompt(s, employee.id)).toBe(false)
  })
})

describe('one owner per thread', () => {
  it('a second employee tagged into a thread follows it; untagged messages stay with the owner', async () => {
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        const called = (name: string) =>
          req.messages.some((m) => m.tool_calls?.some((c) => c.function.name.replace(/__/g, '.') === name))
        if (router && !called('sessions.create'))
          return callTools([{ name: 'sessions.create', args: { title: 'Thread work', instruction: 'Handle it.' } }])
        if (router && !called('sessions.commit'))
          return callTools([{ name: 'sessions.commit', args: { summary: 'thread → started a session' } }])
        return reply('ok')
      },
      { raw: true },
    )
    t = await testApp({ script })
    const s = t.a.services
    const created = await t.req('POST', '/api/employees', { name: 'Vegan', personality: 'Reviewer.' })
    expect(created.status).toBe(201)
    const vegan = (await s.directory.employees.byHandle('vegan'))!
    const general = (await s.chat.channelByName('general'))!.id
    const root = await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@meatless write a script' })
    await settle(t)
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: '@vegan review it please', threadId: root.body.id })
    await settle(t)
    const subs = await s.events.subscriptions.forSubject({ system: 'mp', id: root.body.id })
    const byEmployee = new Map<string, boolean>()
    for (const x of subs) {
      const e = (await s.sessions.require(x.data.sessionId)).data.employeeId
      byEmployee.set(e, (byEmployee.get(e) ?? false) || !!x.data.primary)
    }
    console.log(
      'SUBS',
      vegan.id,
      await Promise.all(
        subs.map(async (x) => [
          (await s.sessions.require(x.data.sessionId)).data.slug,
          (await s.sessions.require(x.data.sessionId)).data.employeeId,
          x.data.primary,
        ]),
      ),
    )
    const meatless = (await s.directory.employees.byHandle('meatless'))!.id
    expect(byEmployee.get(meatless)).toBe(true)
    expect(byEmployee.get(vegan.id)).toBe(false)
    // An untagged follow-up is the owner's; addressing Vegan by name reaches Vegan.
    const events = async () =>
      (
        await s.records.query<any>('event', {
          where: { type: 'message.replied' },
          orderBy: { field: 'createdAt', dir: 'desc' },
          limit: 1,
        })
      ).items[0]
    await t.req(
      'POST',
      `/api/chat/channels/${general}/messages`,
      { text: 'thanks, one more thing', threadId: root.body.id },
      { 'x-mp-skip': '1' },
    )
    const plain = await s.router.plan((await events())!)
    const actors = async (plan: any[]) =>
      Promise.all(plan.filter((d) => d.expectedToAct).map(async (d) => (await s.sessions.require(d.sessionId)).data.employeeId))
    expect(await actors(plain)).toEqual([meatless])
    await t.req('POST', `/api/chat/channels/${general}/messages`, { text: 'Vegan, anything else?', threadId: root.body.id })
    const named = await s.router.plan((await events())!)
    expect(await actors(named)).toEqual([vegan.id])
  })
})

describe('backfilling private work', () => {
  it('marks DM work from before private marking, once, and leaves router contexts shared', async () => {
    const script = Object.assign(
      (req: ModelRequest): ScriptResult => {
        const router = req.messages.some((m) => m.role === 'system' && (m.content ?? '').includes('router context'))
        const called = (name: string) =>
          req.messages.some((m) => m.tool_calls?.some((c) => c.function.name.replace(/__/g, '.') === name))
        if (router && !called('sessions.create'))
          return callTools([{ name: 'sessions.create', args: { title: 'Capital question', instruction: 'Answer it.' } }])
        if (router && !called('sessions.commit'))
          return callTools([{ name: 'sessions.commit', args: { summary: 'dm → started a session' } }])
        return reply('Canberra.')
      },
      { raw: true },
    )
    t = await testApp({ script })
    const s = t.a.services
    const employeeId = (await s.directory.employees.byHandle('meatless'))!.id
    const dm = await t.req('POST', '/api/chat/dms', { members: [{ kind: 'employee', id: employeeId }] })
    await t.req('POST', `/api/chat/channels/${dm.body.id}/messages`, { text: 'capital of Australia?' })
    await settle(t)
    const marked = (await s.records.query<any>('session', {})).items.filter((x: any) => x.data.private)
    expect(marked.length).toBeGreaterThan(0)
    // Pretend it happened before marking existed.
    for (const kind of ['session', 'run'])
      for (const r of (await s.records.query<any>(kind, {})).items)
        if (r.data.private) await s.records.update(kind, r.id, { private: undefined })
    expect((await s.records.query<any>('session', {})).items.some((x: any) => x.data.private)).toBe(false)
    await s.settings.set('upgrade.privateBackfill', null as any, { type: 'system', id: 'test' })

    const r = await backfillPrivateWork(s)
    expect(r.sessions).toBe(marked.length)
    const again = (await s.records.query<any>('session', {})).items.filter((x: any) => x.data.private)
    expect(again.map((x: any) => x.id).sort()).toEqual(marked.map((x: any) => x.id).sort())
    const router = await s.sessions.require((await s.routerSessionFor())!)
    expect(router.data.private).toBeUndefined()
    // Once only.
    expect(await backfillPrivateWork(s)).toEqual({ runs: 0, sessions: 0 })
  })
})

describe('work sessions started before a change', () => {
  it('see the current employee prompt and get tools added since, keeping when they started', async () => {
    const requests: ModelRequest[] = []
    const app = await testApp({
      script: (req) => {
        requests.push(req)
        return reply('ok')
      },
    })
    t = app
    const s = app.a.services
    const employee = (await s.directory.employees.byHandle('meatless'))!
    const routerFirst = (await s.sessions.history(employee.data.routerSessionId!))[0]!
    const stored = String((routerFirst.content as { text: string }).text)
    const full = s.tools.allowed(await s.toolListsFor(employee.id)).map((x) => x.name)
    expect(full).toContain('git.edit_file')
    // A work session from before git.edit_file existed, with the prompt of that time.
    const work = await s.sessions.create({
      employeeId: employee.id,
      title: 'Older work',
      toolset: full.filter((n) => n !== 'git.edit_file'),
      entries: [{ kind: 'system', content: { text: stored } }],
    })
    await s.directory.employees.update(employee.id, { personality: 'Cheerful and thorough.' })

    const r = await app.req('POST', `/api/sessions/${work.id}/message`, { text: 'go on' })
    expect(r.status).toBe(200)
    await until(async () => {
      await app.settle()
      return requests.some((q) => q.messages.some((m) => String(m.content).includes('go on')))
    }, 'the run')
    const req = requests.find((q) => q.messages.some((m) => String(m.content).includes('go on')))!
    const system = String(req.messages[0]!.content)
    expect(system).toContain('Cheerful and thorough.')
    expect(system).toContain(stored.match(/Session started: [^\n]*/)![0])
    expect(req.tools?.map((x) => x.function.name)).toContain('git__edit_file')
    expect(req.messages.some((m) => String(m.content).includes('in addition to the tools you already had: git.edit_file'))).toBe(
      true,
    )
    // The stored history keeps what it was.
    expect((await s.sessions.history(work.id))[0]!.content).toEqual({ text: stored })
  })
})
