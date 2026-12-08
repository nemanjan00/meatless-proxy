import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { choose } from './choose.ts'
import { firesMoreThanDaily } from '../src/pages/schedules.tsx'
import { createMockDataLayer, mockId } from '../src/mock/index.ts'
import { mockRunCosts } from '../src/mock/run-costs.ts'
import { mockSessionMode } from '../src/mock/schedules.ts'

function renderAt(path: string) {
  const data = createMockDataLayer({ now: Date.now() })
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { ...utils, data }
}
const rows = () => screen.queryAllByTestId('schedule-row')
const rowOf = (text: string) => rows().find((r) => r.textContent?.toLowerCase().includes(text.toLowerCase()))!

describe('cost per run in Usage → Activity', () => {
  it('lists scheduled tasks by cost, marks the costly one and says why', async () => {
    renderAt('/usage?view=activity')
    const tasks = await screen.findByTestId('activity-task-costs')
    expect(within(tasks).getByText('Weekly invoice summary')).toBeInTheDocument()
    // The hourly task that continues one session: marked first, with the reason.
    const flagged = within(tasks).getAllByTestId('run-cost-outlier')
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).toHaveTextContent(/× the usual run/)
    expect(flagged[0]).toHaveTextContent(/Large context: about \d+k tokens .* continue one session/)
    expect(flagged[0]).toHaveTextContent('a fresh session per firing would start small')
    const first = within(tasks).getAllByRole('row')[1]!
    expect(first).toHaveTextContent('Deploy queue health check')
    expect(first).toHaveTextContent('one continuing session')
    for (const h of ['Tokens/run', 'p95/run', 'Cost/run', 'Total cost', 'Last run'])
      expect(within(tasks).getByRole('columnheader', { name: new RegExp(h) })).toBeInTheDocument()
    // The people and employees its runs belong to are marked too.
    expect(within(screen.getByTestId('activity-employee-costs')).getAllByTestId('run-cost-outlier').length).toBeGreaterThan(0)
    expect(screen.getByTestId('activity-person-costs')).toBeInTheDocument()
  })

  it('computes like the server: medians, p95 and a mark only over three times the usual run', () => {
    const now = Date.UTC(2026, 4, 20, 12)
    const base = { at: now - 3_600_000, employeeId: 'emp_a', sessionId: 'ses_a', steps: 2, costUsd: 0.1 }
    const runs = Array.from({ length: 200 }, (_, i) => ({ ...base, requesterId: 'con_a', tokens: 100_000 + i }))
    const c = mockRunCosts(runs, now - 24 * 3_600_000, now, (_k, id) => id)
    expect(c.outlierFactor).toBe(3)
    // 200 ordinary runs and a day of the tasks' runs: the usual run is an ordinary one.
    expect(c.medianTokens).toBeGreaterThanOrEqual(100_000)
    expect(c.medianTokens).toBeLessThan(100_200)
    const ana = c.people.find((p) => p.id === 'con_a')!
    expect(ana).toMatchObject({ runs: 200, avgTokens: 100_100, p95Tokens: 100_189 })
    expect(ana.outlier).toBeUndefined()
    const hourly = c.tasks.find((t) => t.taskId === mockId('tsk', 7))!
    expect(hourly.runs).toBe(25)
    expect(hourly.outlier?.times).toBeGreaterThan(3)
    expect(c.tasks.find((t) => t.taskId === mockId('tsk', 2))?.outlier).toBeUndefined()
  })
})

describe('session mode and model in the schedule dialog', () => {
  it('reads how often a schedule fires, like the server', () => {
    const now = Date.parse('2026-09-29T09:00:00Z')
    expect(mockSessionMode({ type: 'cron', cron: '0 * * * *' }, now)).toBe('fresh')
    expect(mockSessionMode({ type: 'cron', cron: '0 9 * * *' }, now)).toBe('continue')
    expect(mockSessionMode({ type: 'once', at: '2026-10-01T10:00:00Z' }, now)).toBe('continue')
    expect(firesMoreThanDaily(['2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z'])).toBe(true)
    expect(firesMoreThanDaily(['2026-10-01T10:00:00Z', '2026-10-02T10:00:00Z'])).toBe(false)
    expect(firesMoreThanDaily(['2026-10-01T10:00:00Z'])).toBe(false)
  })

  it('a new hourly task is fresh by default; choosing a mode and a model sends them', async () => {
    const { data } = renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const create = vi.spyOn(data.api, 'createSchedule')
    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    const dialog = await screen.findByTestId('schedule-dialog')
    await userEvent.type(within(dialog).getByLabelText(/Instruction/), 'Count the new signups')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Recurring' }))
    await choose(within(dialog).getByLabelText('Repeat'), 'Every hour')
    const session = within(dialog).getByLabelText(/^Session/)
    await waitFor(() => expect(session).toHaveTextContent('Automatic (fresh)'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create.mock.calls[0]![0]).not.toHaveProperty('sessionMode')
    expect(create.mock.calls[0]![0]).not.toHaveProperty('model')
    await waitFor(() => expect(rows().length).toBe(8))
    const created = (await data.api.schedules()).items.find((t) => t.instruction === 'Count the new signups')!
    expect(created).toMatchObject({ sessionMode: 'fresh', model: null, defaultModel: 'k3-mini' })

    // A daily one says continue; an explicit choice is sent.
    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    const again = await screen.findByTestId('schedule-dialog')
    await userEvent.type(within(again).getByLabelText(/Instruction/), 'Post the daily brief')
    await userEvent.click(within(again).getByRole('button', { name: 'Recurring' }))
    await choose(within(again).getByLabelText('Repeat'), 'Every day')
    await waitFor(() => expect(within(again).getByLabelText(/^Session/)).toHaveTextContent('Automatic (continue)'))
    await choose(within(again).getByLabelText(/^Session/), 'Fresh session per run')
    await userEvent.click(within(again).getByRole('combobox', { name: /^Model/ }))
    const pop = await screen.findByTestId('model-picker')
    await userEvent.type(within(pop).getByPlaceholderText('Search or type a model name…'), 'tiny-model{Enter}')
    await userEvent.click(within(again).getByRole('button', { name: 'Schedule' }))
    await waitFor(() =>
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ sessionMode: 'fresh', model: 'tiny-model' })),
    )
  })

  it('editing shows the mode and the task default, pins a model and unpins it', async () => {
    const { data } = renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const update = vi.spyOn(data.api, 'updateSchedule')
    const list = vi.spyOn(data.api, 'schedules')
    await userEvent.click(within(rowOf('Deploy queue')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByTestId('schedule-dialog')
    const session = within(dialog).getByLabelText(/^Session/)
    expect(session).toHaveTextContent('Continue one session')
    // An existing task has no automatic choice: it keeps its mode until someone changes it.
    await userEvent.click(session)
    await screen.findByRole('option', { name: 'Fresh session per run' })
    expect(screen.queryByRole('option', { name: /Automatic/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('option', { name: 'Continue one session' }))
    const picker = within(dialog).getByRole('combobox', { name: /^Model/ })
    expect(picker).toHaveTextContent('Task default (k3-mini)')
    await choose(session, 'Fresh session per run')
    await userEvent.click(picker)
    const pop = await screen.findByTestId('model-picker')
    await userEvent.type(within(pop).getByPlaceholderText('Search or type a model name…'), 'tiny-model{Enter}')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith(
        mockId('tsk', 7),
        expect.objectContaining({ sessionMode: 'fresh', model: 'tiny-model' }),
      ),
    )

    // Unpinning sends null; leaving it alone sends nothing. The dialog closes after the save resolves: wait for it.
    // The list reloads after the save (a live reload, debounced): edit again only once it has the pin, or the dialog
    // starts from the old task.
    const closed = () => waitFor(() => expect(screen.queryByTestId('schedule-dialog')).not.toBeInTheDocument())
    await closed()
    await waitFor(async () => {
      const latest = (await list.mock.results.at(-1)!.value) as Awaited<ReturnType<typeof data.api.schedules>>
      expect(latest.items.find((x) => x.id === mockId('tsk', 7))?.model).toBe('tiny-model')
    })
    await act(async () => {})
    await userEvent.click(within(rowOf('Deploy queue')).getByRole('button', { name: 'Edit' }))
    const edit = await screen.findByTestId('schedule-dialog')
    await userEvent.click(within(edit).getByRole('combobox', { name: /^Model/ }))
    const pop2 = await screen.findByTestId('model-picker')
    await userEvent.click(within(pop2).getByRole('option', { name: /Task default/ }))
    await userEvent.click(within(edit).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenLastCalledWith(mockId('tsk', 7), expect.objectContaining({ model: null })))
    await closed()
    await userEvent.click(within(rowOf('Weekly invoice')).getByRole('button', { name: 'Edit' }))
    const third = await screen.findByTestId('schedule-dialog')
    expect(within(third).getByRole('combobox', { name: /^Model/ })).toHaveTextContent('k3')
    await userEvent.click(within(third).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3))
    expect(update.mock.calls[2]![1]).not.toHaveProperty('model')
  })
})
