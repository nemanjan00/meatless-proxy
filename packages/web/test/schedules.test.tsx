import type { Me } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { choose } from './choose.ts'
import { DENSE_PER_DAY, dayKey, entriesByDay, rangeOf, rangeTitle, shift } from '../src/lib/calendar.ts'
import { cronOf, formOfCron, untilPhrase } from '../src/lib/schedules.ts'
import { CON, SES, createMockDataLayer, mockId } from '../src/mock/index.ts'
import { mockDescribe, mockNext } from '../src/mock/schedules.ts'

type Layer = ReturnType<typeof createMockDataLayer>

function renderAt(path: string, tweak?: (data: Layer) => void) {
  const data = createMockDataLayer({ now: Date.now() })
  tweak?.(data)
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return { ...utils, data }
}

const as =
  (access: Me['access'], contactId: string = CON.ana) =>
  (data: Layer) => {
    data.api.me = async () => ({ contactId, name: 'Ana Novak', access, via: 'session' })
  }
const rows = () => screen.queryAllByTestId('schedule-row')
const rowOf = (text: string) => rows().find((r) => r.textContent?.toLowerCase().includes(text.toLowerCase()))!

describe('schedule helpers', () => {
  it('builds cron from the form and reads it back', () => {
    const base = { time: '09:30', weekday: 5, monthDay: 1, cron: '' }
    expect(cronOf({ ...base, preset: 'weekday' })).toBe('30 9 * * 1-5')
    expect(cronOf({ ...base, preset: 'day' })).toBe('30 9 * * *')
    expect(cronOf({ ...base, preset: 'week' })).toBe('30 9 * * 5')
    expect(cronOf({ ...base, preset: 'month', monthDay: 15 })).toBe('30 9 15 * *')
    expect(cronOf({ ...base, preset: 'hour' })).toBe('0 * * * *')
    expect(cronOf({ ...base, preset: 'cron', cron: ' 0 12 * * 2 ' })).toBe('0 12 * * 2')
    expect(cronOf({ ...base, preset: 'day', time: '' })).toBeNull()
    expect(formOfCron('30 9 * * 1-5')).toMatchObject({ preset: 'weekday', time: '09:30' })
    expect(formOfCron('0 16 * * 5')).toMatchObject({ preset: 'week', weekday: 5, time: '16:00' })
    expect(formOfCron('0 8 1 * *')).toMatchObject({ preset: 'month', monthDay: 1 })
    expect(formOfCron('*/5 * * * *')).toMatchObject({ preset: 'cron', cron: '*/5 * * * *' })
    const now = Date.parse('2026-09-29T09:00:00Z')
    expect(untilPhrase('2026-09-29T09:20:00Z', now)).toBe('in 20m')
    expect(untilPhrase('2026-09-29T14:00:00Z', now)).toBe('in 5h')
    expect(untilPhrase('2026-10-03T09:00:00Z', now)).toBe('in 4d')
    expect(untilPhrase(null, now)).toBe('—')
  })

  it('the mock describes and previews like the server', () => {
    expect(mockDescribe({ type: 'cron', cron: '0 9 * * 1-5' }, 'UTC')).toBe('every weekday 09:00 UTC')
    expect(mockDescribe({ type: 'cron', cron: '0 16 * * 5' }, 'UTC')).toBe('every Friday 16:00 UTC')
    expect(mockNext({ type: 'cron', cron: '0 9 * * 1-5' }, Date.parse('2026-10-02T10:00:00Z'), 2)).toEqual([
      '2026-10-05T09:00:00.000Z',
      '2026-10-06T09:00:00.000Z',
    ])
  })
})

describe('Schedules page', () => {
  it('lists tasks and follow-ups by group, in words, with the last run linked to its session', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const upcoming = screen.getByTestId('schedule-group-upcoming')
    expect(within(upcoming).getByText(/weekly invoice summary/)).toBeInTheDocument()
    expect(within(upcoming).getByText('every Friday 14:00 Europe/Belgrade')).toBeInTheDocument()
    expect(within(upcoming).getByText('every weekday 07:00 Europe/Belgrade')).toBeInTheDocument()
    expect(within(upcoming).getByText(/Check CI on !481/)).toBeInTheDocument()
    expect(within(screen.getByTestId('schedule-group-paused')).getByText(/CSV for finance/)).toBeInTheDocument()
    expect(within(screen.getByTestId('schedule-group-finished')).getByText(/vendor call/)).toBeInTheDocument()
    const weekly = rowOf('weekly invoice summary')
    expect(within(weekly).getByText('→ #billing')).toBeInTheDocument()
    expect(within(weekly).getByTestId('last-run').closest('a')).toHaveAttribute('href', `/sessions/${SES.billingIntake}`)
    expect(within(rowOf('Triage new PAY')).getByRole('img', { name: 'Failed' })).toBeInTheDocument()
    expect(within(rowOf('rotate the staging')).getByText(/next in 3h/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('tab', { name: 'Follow-ups' }))
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Check CI on !481')])
  })

  it('runs now, pauses and resumes, and deletes after asking', async () => {
    const { data } = renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const run = vi.spyOn(data.api, 'runSchedule')
    await userEvent.click(within(rowOf('weekly invoice summary')).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(rowOf('weekly invoice summary')).getByRole('img', { name: 'Queued' })).toBeInTheDocument())
    // A follow-up can't be run now.
    expect(within(rowOf('Check CI on !481')).queryByRole('button', { name: 'Run now' })).toBeNull()

    await userEvent.click(within(rowOf('weekly invoice summary')).getByRole('button', { name: 'Pause' }))
    await waitFor(() =>
      expect(within(screen.getByTestId('schedule-group-paused')).getByText(/weekly invoice summary/)).toBeInTheDocument(),
    )
    await userEvent.click(within(rowOf('weekly invoice summary')).getByRole('button', { name: 'Resume' }))
    await waitFor(() =>
      expect(within(screen.getByTestId('schedule-group-upcoming')).getByText(/weekly invoice summary/)).toBeInTheDocument(),
    )

    await userEvent.click(within(rowOf('rotate the staging')).getByRole('button', { name: 'Delete' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(rows().length).toBe(6))
    expect(screen.queryByText(/rotate the staging/)).toBeNull()
  })

  it('creates a recurring task with a preset, previewing when it runs', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    const dialog = await screen.findByTestId('schedule-dialog')
    await userEvent.type(within(dialog).getByLabelText(/Instruction/), 'Summarise yesterday’s refunds')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Recurring' }))
    await choose(within(dialog).getByLabelText('Repeat'), 'Every day')
    const time = within(dialog).getByLabelText('Time')
    await userEvent.clear(time)
    await userEvent.type(time, '08:15')
    const tz = within(dialog).getByLabelText(/Time zone/)
    await userEvent.clear(tz)
    await userEvent.type(tz, 'UTC')
    await waitFor(() => expect(within(dialog).getByTestId('schedule-preview')).toHaveTextContent('every day 08:15 UTC'))
    expect(within(dialog).getByTestId('schedule-preview')).toHaveTextContent('Next:')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    await waitFor(() => expect(rows().length).toBe(8))
    expect(within(rowOf('yesterday’s refunds')).getByTestId('schedule-when')).toHaveTextContent('every day 08:15 UTC')
  })

  it('creates a one-off, and shows why a bad cron is refused', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    const dialog = await screen.findByTestId('schedule-dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Recurring' }))
    await choose(within(dialog).getByLabelText('Repeat'), 'Custom (cron)')
    await userEvent.type(within(dialog).getByLabelText(/Cron/), 'every tuesday')
    await waitFor(() => expect(within(dialog).getByTestId('schedule-preview')).toHaveTextContent(/can't read/))
    // Without an instruction it isn't sent.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Once' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Write what the employee should do.')
    await userEvent.type(within(dialog).getByLabelText(/Instruction/), 'Ping Bob about the offsite')
    await waitFor(() => expect(within(dialog).getByTestId('schedule-preview')).toHaveTextContent(/^once, /))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    await waitFor(() => expect(rows().length).toBe(8))
    const row = rowOf('Ping Bob about the offsite')
    expect(within(row).getByText(/next in/)).toBeInTheDocument()
  })

  it('shows each task by its name, with the instruction beside it', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const weekly = rowOf('weekly invoice summary')
    expect(within(weekly).getByTestId('schedule-name')).toHaveTextContent(/^Weekly invoice summary$/)
    expect(within(weekly).getByTitle(/^Post the weekly invoice summary in #billing/)).toBeInTheDocument()
    expect(within(rowOf('!481')).getByTestId('schedule-name')).toHaveTextContent('Recheck CI on !481')
  })

  it('names a new task as given, or from its instruction when left empty', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    let dialog = await screen.findByTestId('schedule-dialog')
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Refunds digest')
    await userEvent.type(within(dialog).getByLabelText(/Instruction/), 'Summarise yesterday’s refunds for Ana')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    await waitFor(() => expect(rows().length).toBe(8))
    expect(within(rowOf('yesterday’s refunds')).getByTestId('schedule-name')).toHaveTextContent('Refunds digest')

    await userEvent.click(screen.getByRole('button', { name: /New scheduled task/ }))
    dialog = await screen.findByTestId('schedule-dialog')
    await userEvent.type(within(dialog).getByLabelText(/Instruction/), 'ping Bo about lunch anyone?')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schedule' }))
    await waitFor(() => expect(rows().length).toBe(9))
    expect(within(rowOf('about lunch')).getByTestId('schedule-name')).toHaveTextContent('Ping Bo about lunch anyone?')
  })

  it('admins rename a task in its edit dialog; an empty name is refused', async () => {
    const { data } = renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    const update = vi.spyOn(data.api, 'updateSchedule')
    await userEvent.click(within(rowOf('Triage new PAY')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByTestId('schedule-dialog')
    const name = within(dialog).getByLabelText(/^Name/)
    expect(name).toHaveValue('Triage new PAY issues')
    await userEvent.clear(name)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Give it a name.')
    expect(update).not.toHaveBeenCalled()
    await userEvent.type(name, 'Morning PAY triage')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ name: 'Morning PAY triage' })),
    )
    await waitFor(() =>
      expect(within(rowOf('Triage new PAY')).getByTestId('schedule-name')).toHaveTextContent('Morning PAY triage'),
    )
  })

  it('members manage only what they asked for; viewers only look', async () => {
    renderAt('/schedules', as('member'))
    await waitFor(() => expect(rows().length).toBe(7))
    // Ana asked for the weekly summary and the CI follow-up, not Bob's triage.
    expect(within(rowOf('weekly invoice summary')).queryByTestId('schedule-actions')).not.toBeNull()
    expect(within(rowOf('Check CI on !481')).queryByTestId('schedule-actions')).not.toBeNull()
    expect(within(rowOf('Triage new PAY')).queryByTestId('schedule-actions')).toBeNull()
    expect(screen.getByRole('button', { name: /New scheduled task/ })).toBeInTheDocument()
  })

  it('viewers see the list without actions or a New button', async () => {
    renderAt('/schedules', as('viewer', CON.bob))
    await waitFor(() => expect(rows().length).toBe(7))
    expect(screen.queryAllByTestId('schedule-actions')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /New scheduled task/ })).toBeNull()
  })

  it('is in the sidebar next to Triggers', async () => {
    renderAt('/now')
    const link = await screen.findByRole('link', { name: 'Schedules' })
    expect(link).toHaveAttribute('href', '/schedules')
  })

  it('filters by state and by name', async () => {
    renderAt('/schedules?state=disabled')
    await waitFor(() => expect(rows().length).toBe(2))
    expect(rows().map((r) => r.querySelector('[data-testid=schedule-name]')?.textContent)).toEqual([
      'Monthly invoice export',
      'Vendor call reminder',
    ])
    await choose(screen.getByRole('combobox', { name: 'State' }), 'Any state')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.type(screen.getByLabelText('Search by name'), 'INVOICE')
    await waitFor(() => expect(rows().length).toBe(2))
    await userEvent.type(screen.getByLabelText('Search by name'), ' nothing like it')
    expect(await screen.findByText('No scheduled task matches these filters.')).toBeInTheDocument()
    await userEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]!)
    await waitFor(() => expect(rows().length).toBe(7))
  })
})

describe('calendar helpers', () => {
  it('shows a week from Monday, or a month padded to whole weeks, and steps through them', () => {
    const wed = new Date(2026, 11, 9)
    const week = rangeOf('week', wed)
    expect(week.days.map(dayKey)).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
    ])
    expect(dayKey(week.to)).toBe('2026-12-14')
    const month = rangeOf('month', wed)
    expect(dayKey(month.from)).toBe('2026-11-30')
    expect(dayKey(month.to)).toBe('2027-01-04')
    expect(month.days.length % 7).toBe(0)
    expect(rangeTitle('week', wed)).toBe('Dec 7 – 13, 2026')
    expect(rangeTitle('week', new Date(2026, 11, 1))).toBe('Nov 30 – Dec 6, 2026')
    expect(rangeTitle('week', new Date(2026, 11, 30))).toBe('Dec 28, 2026 – Jan 3, 2027')
    expect(rangeTitle('month', wed)).toBe('December 2026')
    expect(dayKey(shift('week', wed, 1))).toBe('2026-12-16')
    expect(dayKey(shift('month', new Date(2026, 0, 31), 1))).toBe('2026-02-01')
    expect(dayKey(shift('month', wed, -1))).toBe('2026-11-01')
  })

  it('collapses a task that runs more than a few times a day into one row per day', () => {
    const task = (id: string, description: string) =>
      ({ id, name: id, description, timezone: 'UTC', enabled: true, employee: { id: 'emp', name: 'Ana' } }) as never
    const at = (h: number, d = 9) => new Date(2026, 11, d, h).toISOString()
    const hourly = Array.from({ length: 24 }, (_, h) => at(h))
    const byDay = entriesByDay(
      {
        from: '',
        to: '',
        items: [
          {
            taskId: 'hourly',
            occurrences: hourly.slice(12),
            truncated: false,
            runs: hourly.slice(0, 12).map((a) => ({ at: a, state: 'completed', outcome: 'done' })),
          },
          { taskId: 'few', occurrences: [at(9), at(17), at(9, 10)], truncated: false, runs: [] },
          { taskId: 'hidden', occurrences: [at(8)], truncated: false, runs: [] },
        ],
      },
      [task('hourly', 'every hour UTC'), task('few', 'every day 09:00 UTC')],
    )
    const day = byDay.get('2026-12-09')!
    expect(day.map((e) => [e.task.id, e.type])).toEqual([
      ['hourly', 'dense'],
      ['few', 'next'],
      ['few', 'next'],
    ])
    expect(day[0]).toMatchObject({ label: 'every hour', next: 12 })
    expect(day[0]!.type === 'dense' && day[0]!.runs).toHaveLength(12)
    expect(byDay.get('2026-12-10')!.map((e) => e.type)).toEqual(['next'])
    // At the threshold it isn't collapsed.
    const edge = entriesByDay(
      { from: '', to: '', items: [{ taskId: 'few', occurrences: hourly.slice(0, DENSE_PER_DAY), truncated: false, runs: [] }] },
      [task('few', 'every hour UTC')],
    )
    expect(edge.get('2026-12-09')!.every((e) => e.type === 'next')).toBe(true)
  })

  it('keeps a dense task one row on a day it runs only a few more times (late today, the edge of the range)', () => {
    const task = (id: string, description: string) =>
      ({ id, name: id, description, timezone: 'UTC', enabled: true, employee: { id: 'emp', name: 'Ana' } }) as never
    const at = (h: number, d: number) => new Date(2026, 11, d, h).toISOString()
    // Evening: 3 hours left today, then a whole day tomorrow.
    const occurrences = [21, 22, 23].map((h) => at(h, 9)).concat(Array.from({ length: 24 }, (_, h) => at(h, 10)))
    const byDay = entriesByDay({ from: '', to: '', items: [{ taskId: 'hourly', occurrences, truncated: false, runs: [] }] }, [
      task('hourly', 'every hour UTC'),
    ])
    expect(byDay.get('2026-12-09')!.map((e) => e.type)).toEqual(['dense'])
    expect(byDay.get('2026-12-09')![0]).toMatchObject({ next: 3 })
    expect(byDay.get('2026-12-10')!.map((e) => e.type)).toEqual(['dense'])
  })
})

describe('Schedules calendar', () => {
  const HOURLY = mockId('tsk', 7)
  const week = () => screen.findByTestId('calendar-week')
  const title = () => screen.getByTestId('calendar-title')
  const width = window.innerWidth
  afterEach(() => {
    window.innerWidth = width
  })

  it('switches between list and calendar', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.click(screen.getByRole('tab', { name: 'Calendar' }))
    await week()
    expect(rows()).toHaveLength(0)
    expect(screen.getByRole('tab', { name: 'Calendar' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.click(screen.getByRole('tab', { name: 'List' }))
    await waitFor(() => expect(rows().length).toBe(7))
    expect(screen.queryByTestId('calendar-week')).toBeNull()
  })

  it('opens on the week of the date in the URL, and steps by week and month', async () => {
    renderAt('/schedules?view=calendar&date=2026-12-09')
    await week()
    expect(title()).toHaveTextContent('Dec 7 – 13, 2026')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(title()).toHaveTextContent('Dec 14 – 20, 2026'))
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }))
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() => expect(title()).toHaveTextContent('Nov 30 – Dec 6, 2026'))
    expect(screen.getAllByTestId('calendar-day').map((d) => d.dataset.day)[0]).toBe('2026-11-30')

    // The week's anchor is Dec 2: its month is December.
    await userEvent.click(screen.getByRole('tab', { name: 'Month' }))
    await screen.findByTestId('calendar-month')
    expect(title()).toHaveTextContent('December 2026')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(title()).toHaveTextContent('January 2027'))
    expect(screen.getAllByTestId('calendar-day').length % 7).toBe(0)

    await userEvent.click(screen.getByRole('button', { name: 'Today' }))
    await waitFor(() => expect(title()).toHaveTextContent(rangeTitle('month', new Date())))
    expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Week' }))
    await waitFor(() => expect(title()).toHaveTextContent(rangeTitle('week', new Date())))
  })

  it('shows upcoming times and past runs with their outcome, and an hourly task as one row a day', async () => {
    renderAt(`/schedules?view=calendar&date=${dayKey(new Date(Date.now() - 86_400_000))}`)
    const grid = await week()
    // The triage task's last run, a day ago, failed.
    await waitFor(() => expect(within(grid).getAllByRole('img', { name: 'Failed' }).length).toBeGreaterThan(0))
    const triage = within(grid)
      .getAllByTestId('calendar-entry')
      .filter((e) => e.dataset.task === mockId('tsk', 2) && e.dataset.kind === 'run')
    expect(triage.length).toBeGreaterThan(0)

    // The hourly task: never a row per hour, one "every hour" row on each day it runs.
    const dense = within(grid)
      .getAllByTestId('calendar-dense')
      .filter((e) => e.dataset.task === HOURLY)
    expect(dense.length).toBeGreaterThan(0)
    for (const d of dense) expect(within(d).getByTestId('dense-label')).toHaveTextContent('every hour')
    const days = new Set(dense.map((d) => d.closest<HTMLElement>('[data-testid=calendar-day]')!.dataset.day))
    expect(days.size).toBe(dense.length)
    expect(
      within(grid)
        .queryAllByTestId('calendar-entry')
        .filter((e) => e.dataset.task === HOURLY),
    ).toHaveLength(0)
  })

  it('filters the calendar by name, and opens a task with its next times and recent runs', async () => {
    const { data } = renderAt('/schedules?view=calendar')
    const grid = await week()
    const hourly = await waitFor(() => {
      const found = within(grid)
        .getAllByTestId('calendar-dense')
        .find((e) => e.dataset.task === HOURLY)
      expect(found).toBeTruthy()
      return found!
    })
    await userEvent.type(screen.getByLabelText('Search by name'), 'deploy queue')
    await waitFor(() =>
      expect(
        [...within(grid).queryAllByTestId('calendar-entry'), ...within(grid).queryAllByTestId('calendar-dense')].every(
          (e) => e.dataset.task === HOURLY,
        ),
      ).toBe(true),
    )

    const occurrences = vi.spyOn(data.api, 'scheduleOccurrences')
    await userEvent.click(within(screen.getByTestId('calendar-week')).getAllByTestId('calendar-dense')[0] ?? hourly)
    const detail = await screen.findByTestId('schedule-detail')
    expect(within(detail).getByText('Deploy queue health check')).toBeInTheDocument()
    expect(within(detail).getByText('every hour UTC')).toBeInTheDocument()
    await waitFor(() => expect(within(within(detail).getByTestId('detail-next')).getAllByRole('listitem')).toHaveLength(5))
    await waitFor(() => expect(within(detail).getAllByTestId('detail-run').length).toBe(8))
    expect(within(detail).getAllByRole('img', { name: 'Done' }).length).toBeGreaterThan(0)
    expect(occurrences).toHaveBeenCalledWith(expect.objectContaining({ taskId: HOURLY }))
    // Edit goes to the edit dialog.
    await userEvent.click(within(detail).getByRole('button', { name: 'Edit' }))
    const edit = await screen.findByTestId('schedule-dialog')
    expect(within(edit).getByLabelText(/^Name/)).toHaveValue('Deploy queue health check')
  })

  it('opens a task from the list by its name', async () => {
    renderAt('/schedules')
    await waitFor(() => expect(rows().length).toBe(7))
    await userEvent.click(within(rowOf('weekly invoice summary')).getByTestId('schedule-name'))
    const detail = await screen.findByTestId('schedule-detail')
    expect(within(detail).getByText('every Friday 14:00 Europe/Belgrade')).toBeInTheDocument()
    await waitFor(() => expect(within(detail).getAllByTestId('detail-run').length).toBeGreaterThan(0))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('schedule-detail')).toBeNull())
  })

  it('is an agenda, day by day, on a phone', async () => {
    window.innerWidth = 400
    renderAt('/schedules?view=calendar')
    const agenda = await screen.findByTestId('calendar-agenda')
    expect(screen.queryByTestId('calendar-week')).toBeNull()
    const days = within(agenda).getAllByTestId('agenda-day')
    expect(days.length).toBeGreaterThan(0)
    expect(days.map((d) => d.dataset.day)).toEqual([...days.map((d) => d.dataset.day!)].sort())
    expect(within(agenda).getByText('Today')).toBeInTheDocument()
  })

  it('the mock refuses a bad range and caps a dense task', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    await expect(data.api.scheduleOccurrences({ from: 'x', to: new Date().toISOString() })).rejects.toThrow(/ISO/)
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()
    await expect(data.api.scheduleOccurrences({ from: iso(now), to: iso(now - 1) })).rejects.toThrow(/after/)
    await expect(data.api.scheduleOccurrences({ from: iso(now), to: iso(now + 70 * 86_400_000) })).rejects.toThrow(/62 days/)
    const r = await data.api.scheduleOccurrences({ from: iso(now), to: iso(now + 7 * 86_400_000), taskId: HOURLY })
    expect(r.items).toHaveLength(1)
    expect(r.items[0]!.occurrences.length).toBeGreaterThanOrEqual(167)
    expect(r.items[0]!.truncated).toBe(false)
  })
})
