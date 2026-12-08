import type { EmployeeSetup, ProposalHeldItem, ProposalSchedule } from '@mp/api'

/** Field labels, in the order the review page shows them. */
export const SETUP_LABELS: Record<keyof EmployeeSetup, string> = {
  name: 'Name',
  handle: 'Handle',
  role: 'Role',
  description: 'What it does',
  personality: 'Personality',
  instructions: 'Standing instructions',
  model: 'Model',
  toolAllow: 'Tools',
  toolDeny: 'Never these tools',
  projects: 'Projects',
  channels: 'Channels',
  watch: 'Watches',
  schedules: 'Schedules',
  limits: 'Daily limits',
  integrations: 'Integrations to connect',
}

/** A list as one item per line, and back (commas also split; blanks dropped, duplicates kept once). */
export const listText = (v: string[] | undefined) => (v ?? []).join('\n')
export const parseList = (text: string) => [
  ...new Set(
    text
      .split(/[\n,]/)
      .map((x) => x.trim())
      .filter(Boolean),
  ),
]

/** The draft with a held item added: lists are merged, anything else replaces. */
export function addHeld(draft: EmployeeSetup, item: ProposalHeldItem): EmployeeSetup {
  const cur = draft[item.field]
  if (Array.isArray(item.value)) {
    const merged = [...((Array.isArray(cur) ? cur : []) as unknown[])]
    for (const v of item.value) if (!merged.some((m) => JSON.stringify(m) === JSON.stringify(v))) merged.push(v)
    return { ...draft, [item.field]: merged }
  }
  return { ...draft, [item.field]: item.value }
}

/** Whether a held item is already in the draft. */
export function heldAdded(draft: EmployeeSetup, item: ProposalHeldItem): boolean {
  const cur = draft[item.field]
  if (Array.isArray(item.value))
    return Array.isArray(cur) && item.value.every((v) => (cur as unknown[]).some((m) => JSON.stringify(m) === JSON.stringify(v)))
  return JSON.stringify(cur) === JSON.stringify(item.value)
}

/** The draft as the approve call sends it: strings trimmed, empty text left out. */
export function cleanSetup(draft: EmployeeSetup): EmployeeSetup {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(draft)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string') {
      if (v.trim()) out[k] = v.trim()
      continue
    }
    out[k] = v
  }
  return out as EmployeeSetup
}

/** A schedule in words: "every monday at 09:00", "cron 0 9 * * 1", "at friday 16:00". */
export function scheduleWhen(s: ProposalSchedule): string {
  const when = s.every ? `every ${s.every}` : s.cron ? `cron ${s.cron}` : s.at ? `at ${s.at}` : 'no time set'
  return `${when}${s.timezone ? ` (${s.timezone})` : ''}${s.channel ? `, reports in #${s.channel.replace(/^#/, '')}` : ''}`
}

/** A held item's value in words, with project and channel names. */
export function heldText(item: ProposalHeldItem, names: Record<string, string>): string {
  const v = item.value
  if (Array.isArray(v))
    return v
      .map((x) =>
        typeof x === 'string'
          ? (names[x] ?? x)
          : typeof x === 'object' && x && 'channel' in x
            ? String((x as { channel: unknown }).channel)
            : JSON.stringify(x),
      )
      .join(', ')
  if (v && typeof v === 'object')
    return Object.entries(v)
      .map(([k, x]) => `${k === 'maxTokensPerDay' ? 'tokens a day' : k === 'maxCostUsdPerDay' ? '$ a day' : k}: ${String(x)}`)
      .join(', ')
  return String(v)
}
