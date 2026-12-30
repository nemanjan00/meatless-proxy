import type { EmployeeSetup, ProposalSchedule, ProposalState, ProposalSummary, SkillInstallProposal } from '@mp/api'
import { CircleCheck, CircleX, ExternalLink, Loader, Plus, Stamp, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { MemoryCleanupProposal } from '@/components/memory-cleanup.tsx'
import { channelLabel } from '@/components/new-skill-dialog.tsx'
import { Page, SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { ExternalNote, SkillPreviewDialog } from '@/components/skill-catalog.tsx'
import { SkillLearnProposal } from '@/components/skill-learn.tsx'
import { selectClass } from '@/components/start-form.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { Can, useAuth } from '@/lib/auth.tsx'
import { timeAgo } from '@/lib/format.ts'
import { SETUP_LABELS, addHeld, cleanSetup, heldAdded, heldText, listText, parseList, scheduleWhen } from '@/lib/proposals.ts'
import { cn } from '@/lib/utils.ts'

const STATE: Record<ProposalState, { icon: ReactNode; label: string; color: string }> = {
  pending: { icon: <Stamp />, label: 'Waiting for approval', color: 'var(--blue)' },
  approving: { icon: <Loader />, label: 'Being set up', color: 'var(--status-running)' },
  approved: { icon: <CircleCheck />, label: 'Approved', color: 'var(--status-completed)' },
  rejected: { icon: <CircleX />, label: 'Rejected', color: 'var(--status-failed)' },
}

function StateIcon({ state }: { state: ProposalState }) {
  const s = STATE[state]
  return (
    <span
      className="inline-flex shrink-0 [&_svg]:size-3.5"
      style={{ color: s.color }}
      title={s.label}
      role="img"
      aria-label={s.label}
    >
      {s.icon}
    </span>
  )
}

const TYPE_LABELS: Record<string, string> = {
  'employee.new': 'New employee',
  'employee.change': 'Change to an employee',
  'memory.cleanup': 'Memory cleanup',
  'skill.install': 'Install a public skill',
  'skill.learn': 'Learned from work',
}
const typeLabel = (t: string) => TYPE_LABELS[t] ?? t

/** A `skill.install` proposal: the public skill, where it would apply, and why; a preview before approving. */
function SkillProposalSection({ skill }: { skill: SkillInstallProposal }) {
  const [preview, setPreview] = useState<string | null>(null)
  return (
    <section className="flex flex-col gap-3" data-testid="proposal-skill">
      <SectionTitle>The skill</SectionTitle>
      <div className="flex flex-col gap-1 rounded-lg border px-3 py-2">
        <span className="font-mono text-mini font-medium">{skill.name}</span>
        <span className="text-mini text-fg-secondary">{skill.description}</span>
        <a
          href={skill.url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex w-fit items-center gap-1 font-mono text-micro text-[#828fff] hover:underline"
        >
          {skill.repo}
          {skill.path ? `/${skill.path}` : ''}
          {skill.ref ? `@${skill.ref}` : ''} <ExternalLink className="size-3" />
        </a>
        <span className="text-micro text-fg-tertiary">
          Applies{' '}
          {skill.project ? `to ${skill.project.name}` : skill.channel ? `in ${channelLabel(skill.channel)} only` : 'company-wide'}
          {skill.channel && skill.alwaysApply
            ? `; ${skill.alwaysApply === true ? 'it is' : `${skill.alwaysApply} is`} applied always there`
            : ''}
        </span>
      </div>
      {skill.reason && (
        <p className="text-mini text-fg-secondary">
          <span className="text-fg-tertiary">Why: </span>
          {skill.reason}
        </p>
      )}
      <ExternalNote />
      {skill.installedSkillId ? (
        <Link to={`/skills/${skill.installedSkillId}`} className="text-mini text-[#828fff] hover:underline">
          Open the installed skill
        </Link>
      ) : (
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setPreview(skill.id)}>
          Preview it
        </Button>
      )}
      <SkillPreviewDialog refId={preview} onOpenChange={(o) => !o && setPreview(null)} install={false} />
    </section>
  )
}

/**
 * `/proposals`: what employees drafted for people (new employees, changes), for admins to approve.
 * `/proposals?mine=1` ("My requests"), and the whole page for a member: the ones you asked for, read-only.
 */
export function ProposalsPage() {
  const { can } = useAuth()
  const admin = can('admin')
  const [params] = useSearchParams()
  const mine = !admin || params.get('mine') === '1'
  const [filter, setFilter] = useState<'pending' | 'all'>(mine ? 'all' : 'pending')
  const list = useLoad(
    (a) =>
      a.proposals({ ...(filter === 'pending' ? { state: 'pending' as const } : {}), ...(mine && admin ? { mine: true } : {}) }),
    [filter, mine, admin],
  )
  return (
    <Page
      title={mine ? 'My requests' : 'Proposals'}
      icon={<Stamp />}
      filters={
        <div className="flex items-center gap-1" role="tablist" aria-label="Show">
          {(['pending', 'all'] as const).map((f) => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={filter === f}
              onClick={() => setFilter(f)}
              className={cn(
                'h-6 rounded-md px-2 text-micro transition-colors duration-100',
                filter === f ? 'bg-secondary text-foreground' : 'text-fg-tertiary hover:bg-secondary',
              )}
            >
              {f === 'pending' ? 'Waiting' : 'All'}
            </button>
          ))}
        </div>
      }
    >
      <Can need="member" fallback={<EmptyState text="Members and admins see proposals; you can only read here." />}>
        <p className="border-b px-6 py-3 text-micro text-fg-tertiary" data-testid="proposals-explainer">
          {mine ? (
            <>
              New employees and changes an employee drafted for you. Nothing is set up until an admin approves; what you may not
              grant yourself is held for the admin.
              {admin && (
                <>
                  {' '}
                  <Link to="/proposals" className="text-[#828fff] hover:underline">
                    All proposals
                  </Link>
                </>
              )}
            </>
          ) : (
            <>
              An HR employee interviews whoever asks for a new employee (or a change to one), drafts the setup and proposes it.
              Nothing is set up until an admin approves; what the person may not grant is held for you to add or leave out.
            </>
          )}
        </p>
        {list.error ? (
          <ErrorState error={list.error} retry={list.reload} />
        ) : !list.data ? (
          <LoadingRows />
        ) : !list.data.items.length ? (
          <EmptyState
            text={
              filter === 'pending'
                ? 'Nothing waiting for approval.'
                : mine
                  ? 'You haven’t asked for anything yet. Ask an HR employee, or the assistant, for a new employee.'
                  : 'No proposals yet.'
            }
          />
        ) : (
          <ul className="flex flex-col py-1">
            {list.data.items.map((p) => (
              <ProposalRow key={p.id} p={p} />
            ))}
          </ul>
        )}
      </Can>
    </Page>
  )
}

function ProposalRow({ p }: { p: ProposalSummary }) {
  return (
    <li>
      <Link
        to={`/proposals/${p.id}`}
        data-testid="proposal-row"
        className="flex h-9 items-center gap-3 px-6 transition-colors duration-100 hover:bg-secondary"
      >
        <StateIcon state={p.state} />
        <span className="min-w-0 truncate text-fg-secondary">{p.title}</span>
        {p.heldCount > 0 && p.state === 'pending' && (
          <span className="shrink-0 rounded-sm bg-level-3 px-1.5 text-tiny text-[var(--orange)]">{p.heldCount} held</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 text-micro text-fg-tertiary">
          <span className="hidden sm:inline">
            {p.proposedBy.system
              ? `${p.proposedBy.system === 'dreaming' ? 'Dreaming' : 'Housekeeping'} for ${p.proposedBy.employee.name}`
              : `${p.requester.name} via ${p.proposedBy.employee.name}`}
          </span>
          <span className="text-fg-quaternary">{timeAgo(p.createdAt)}</span>
        </span>
      </Link>
    </li>
  )
}

function Field({ id, label, now, children }: { id: string; label: string; now?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-micro font-medium text-fg-secondary">
        {label}
      </label>
      {children}
      {now !== undefined && now !== null && now !== '' && (
        <p className="text-micro text-fg-quaternary">
          Now: <span className="whitespace-pre-wrap">{now}</span>
        </p>
      )}
    </div>
  )
}

/** One schedule, editable: what, and when (every, cron or at). */
function ScheduleEditor({
  s,
  index,
  disabled,
  onChange,
  onRemove,
}: {
  s: ProposalSchedule
  index: number
  disabled: boolean
  onChange(s: ProposalSchedule): void
  onRemove(): void
}) {
  const kind = s.cron !== undefined ? 'cron' : s.at !== undefined ? 'at' : 'every'
  const value = s[kind] ?? ''
  const setWhen = (k: 'every' | 'cron' | 'at', v: string) => {
    const { every: _e, cron: _c, at: _a, ...rest } = s
    onChange({ ...rest, [k]: v })
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border p-2" data-testid="schedule-editor">
      <Textarea
        aria-label={`Schedule ${index + 1}: what to do`}
        value={s.instruction}
        onChange={(e) => onChange({ ...s, instruction: e.target.value })}
        rows={2}
        disabled={disabled}
      />
      <div className="flex items-center gap-1.5">
        <select
          aria-label={`Schedule ${index + 1}: when`}
          className={cn(selectClass, 'w-24')}
          value={kind}
          onChange={(e) => setWhen(e.target.value as 'every' | 'cron' | 'at', value)}
          disabled={disabled}
        >
          <option value="every">every</option>
          <option value="cron">cron</option>
          <option value="at">at</option>
        </select>
        <Input
          aria-label={`Schedule ${index + 1}: time`}
          value={value}
          onChange={(e) => setWhen(kind, e.target.value)}
          className="font-mono text-micro"
          disabled={disabled}
        />
        {!disabled && (
          <Button type="button" variant="ghost" size="icon" aria-label={`Remove schedule ${index + 1}`} onClick={onRemove}>
            <Trash2 />
          </Button>
        )}
      </div>
      <p className="text-micro text-fg-quaternary">{scheduleWhen(s)}</p>
    </div>
  )
}

/** `/proposals/:id`: the whole proposed setup as fields to edit, held items to add, then Approve or Reject. */
export function ProposalPage() {
  const { id = '' } = useParams()
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useAuth()
  const admin = can('admin')
  const loaded = useLoad((a) => a.proposal(id), [id])
  const [draft, setDraft] = useState<EmployeeSetup | null>(null)
  const [busy, setBusy] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const p = loaded.data
  useEffect(() => {
    if (p) setDraft(structuredClone(p.payload))
  }, [p])

  if (loaded.error) return <Page title="Proposal">{<ErrorState error={loaded.error} retry={loaded.reload} />}</Page>
  if (!p || !draft) return <Page title="Proposal">{<LoadingRows />}</Page>
  // Dreaming's memory edits have their own review (components/memory-cleanup.tsx).
  if (p.type === 'memory.cleanup') return <MemoryCleanupProposal p={p} reload={loaded.reload} />
  if (p.type === 'skill.learn') return <SkillLearnProposal key={p.updatedAt} p={p} reload={loaded.reload} />

  // Only an admin edits and decides; the member who asked follows it, read-only.
  const pending = p.state === 'pending' && admin
  const isNew = p.type === 'employee.new'
  const isSkill = p.type === 'skill.install'
  const set = <K extends keyof EmployeeSetup>(k: K, v: EmployeeSetup[K] | undefined) => setDraft((d) => ({ ...d!, [k]: v }))
  const shown = (k: keyof EmployeeSetup) => isNew || k in draft || (p.current && k in p.current)
  const nameOf = (x: string) => p.names[x] ?? x

  const approve = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.approveProposal(p.id, isSkill ? {} : { payload: cleanSetup(draft) })
      const employeeId = r.proposal.result?.employeeId
      const skillId = r.proposal.result?.skillId
      toast(r.applied ? 'Approved' : 'Already approved', {
        description: isSkill
          ? `${p.skill?.name ?? 'The skill'} is installed.`
          : isNew
            ? `${draft.name ?? 'The employee'} is set up. Next: its integrations.`
            : 'The change is applied.',
      })
      if (isNew && typeof employeeId === 'string') navigate(`/employees/${employeeId}?new=1`)
      else if (isSkill && typeof skillId === 'string') navigate(`/skills/${skillId}`)
      else loaded.reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const reject = async () => {
    if (busy || !note.trim()) return
    setBusy(true)
    try {
      await api.rejectProposal(p.id, note.trim())
      toast('Rejected', { description: `${p.proposedBy.employee.name} tells ${p.requester.name} why.` })
      setRejecting(false)
      loaded.reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const text = (k: 'name' | 'handle' | 'role' | 'model', placeholder?: string) =>
    shown(k) && (
      <Field id={`pp-${k}`} label={SETUP_LABELS[k]} now={p.current?.[k]}>
        <Input
          id={`pp-${k}`}
          value={draft[k] ?? ''}
          onChange={(e) => set(k, e.target.value)}
          disabled={!pending}
          placeholder={placeholder}
          className={k === 'handle' || k === 'model' ? 'font-mono text-micro' : undefined}
        />
      </Field>
    )
  const long = (k: 'description' | 'personality' | 'instructions', rows: number) =>
    shown(k) && (
      <Field id={`pp-${k}`} label={SETUP_LABELS[k]} now={p.current?.[k]}>
        <Textarea
          id={`pp-${k}`}
          value={draft[k] ?? ''}
          onChange={(e) => set(k, e.target.value)}
          rows={rows}
          disabled={!pending}
        />
      </Field>
    )
  const list = (k: 'toolAllow' | 'toolDeny' | 'integrations', hint: string) =>
    shown(k) && (
      <Field id={`pp-${k}`} label={`${SETUP_LABELS[k]} · ${hint}`} now={p.current?.[k]?.join(', ')}>
        <Textarea
          id={`pp-${k}`}
          value={listText(draft[k])}
          onChange={(e) => set(k, parseList(e.target.value))}
          rows={Math.min(8, Math.max(2, (draft[k]?.length ?? 0) + 1))}
          className="font-mono text-micro"
          disabled={!pending}
        />
      </Field>
    )
  const chips = (k: 'projects' | 'channels') =>
    !!draft[k]?.length && (
      <Field id={`pp-${k}`} label={SETUP_LABELS[k]}>
        <div id={`pp-${k}`} className="flex flex-wrap gap-1">
          {draft[k]!.map((x) => (
            <span key={x} className="inline-flex h-6 items-center gap-1 rounded-md border px-2 text-micro">
              {nameOf(x)}
              {pending && (
                <button
                  type="button"
                  aria-label={`Remove ${nameOf(x)}`}
                  className="text-fg-quaternary hover:text-foreground"
                  onClick={() =>
                    set(
                      k,
                      draft[k]!.filter((y) => y !== x),
                    )
                  }
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      </Field>
    )

  return (
    <Page
      title={p.title}
      icon={<StateIcon state={p.state} />}
      actions={
        <Can need="admin">
          {pending && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setRejecting(true)} disabled={busy}>
                Reject
              </Button>
              <Button size="sm" onClick={approve} disabled={busy} data-testid="approve-proposal">
                {busy ? 'Setting up…' : isSkill ? 'Approve and install' : isNew ? 'Approve and create' : 'Approve change'}
              </Button>
            </>
          )}
        </Can>
      }
    >
      <div className="flex min-h-full flex-col md:flex-row">
        <div className="mx-auto flex w-full max-w-[720px] min-w-0 flex-1 flex-col gap-5 px-6 py-6">
          {p.summary && <p className="text-regular text-fg-secondary">{p.summary}</p>}
          {!admin && (p.state === 'pending' || p.state === 'approving') && (
            <div className="rounded-lg border px-3 py-2 text-mini" data-testid="proposal-outcome">
              {p.state === 'pending'
                ? `Waiting for an admin. ${p.proposedBy.employee.name} tells you when it is decided.`
                : 'Approved; it is being set up.'}
            </div>
          )}
          {p.state === 'approved' && (
            <div className="rounded-lg border px-3 py-2 text-mini" data-testid="proposal-outcome">
              Approved by {p.decidedBy?.name ?? 'an admin'} {timeAgo(p.decidedAt)}.{' '}
              {typeof p.result?.skillId === 'string' && (
                <Link to={`/skills/${p.result.skillId}`} className="text-[#828fff] hover:underline">
                  Open the skill
                </Link>
              )}
              {typeof p.result?.employeeId === 'string' && (
                <Link to={`/employees/${p.result.employeeId}`} className="text-[#828fff] hover:underline">
                  Open the employee
                </Link>
              )}
            </div>
          )}
          {p.state === 'rejected' && (
            <div className="rounded-lg border px-3 py-2 text-mini" data-testid="proposal-outcome">
              Rejected by {p.decidedBy?.name ?? 'an admin'} {timeAgo(p.decidedAt)}: {p.note}
            </div>
          )}
          {(error || p.error) && (
            <p role="alert" className="rounded-lg border border-[var(--red)]/40 px-3 py-2 text-mini text-[var(--red)]">
              {error ?? `The last approval failed: ${p.error}`}
            </p>
          )}

          {p.held.length > 0 && (
            <section className="flex flex-col gap-2" data-testid="held-items">
              <SectionTitle>Held for an admin</SectionTitle>
              <p className="text-micro text-fg-tertiary">
                {admin
                  ? `${p.requester.name} may not grant these. They are not in the setup unless you add them.`
                  : 'You may not grant these yourself. An admin decides whether to add them.'}
              </p>
              {p.held.map((h) => {
                const added = heldAdded(draft, h)
                return (
                  <div
                    key={`${h.field}:${JSON.stringify(h.value)}`}
                    className="flex items-start gap-3 rounded-lg border px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-mini">
                        <span className="font-medium">{SETUP_LABELS[h.field] ?? h.field}:</span> {heldText(h, p.names)}
                      </div>
                      <div className="text-micro text-fg-tertiary">{h.reason}</div>
                    </div>
                    {pending && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={added}
                        onClick={() => setDraft((d) => addHeld(d!, h))}
                        aria-label={`Add ${SETUP_LABELS[h.field] ?? h.field}`}
                      >
                        {added ? 'Added' : 'Add'}
                      </Button>
                    )}
                  </div>
                )
              })}
            </section>
          )}

          {p.skill ? (
            <SkillProposalSection skill={p.skill} />
          ) : (
            <section className="flex flex-col gap-3" data-testid="proposal-setup">
              <SectionTitle>{isNew ? 'The new employee' : `The change to ${p.target?.name ?? 'the employee'}`}</SectionTitle>
              {text('name')}
              {text('handle')}
              {text('role')}
              {long('description', 2)}
              {long('personality', 2)}
              {long('instructions', 6)}
              {text('model', 'The deployment default')}
              {list('toolAllow', 'one name or pattern per line')}
              {list('toolDeny', 'one per line')}
              {chips('projects')}
              {chips('channels')}
              {!!draft.watch?.length && (
                <Field id="pp-watch" label={SETUP_LABELS.watch}>
                  <ul id="pp-watch" className="text-mini">
                    {draft.watch.map((w) => (
                      <li key={`${w.source}:${w.channel}`}>
                        {w.source} {w.channel}
                        {w.when ? ` (${w.when})` : ''}
                      </li>
                    ))}
                  </ul>
                </Field>
              )}
              {(isNew || !!draft.schedules?.length) && (
                <div className="flex flex-col gap-1.5">
                  <SectionTitle
                    actions={
                      pending && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            set('schedules', [...(draft.schedules ?? []), { instruction: '', every: 'monday at 09:00' }])
                          }
                        >
                          <Plus />
                          Add
                        </Button>
                      )
                    }
                  >
                    {SETUP_LABELS.schedules}
                  </SectionTitle>
                  {!draft.schedules?.length && <p className="text-micro text-fg-quaternary">None.</p>}
                  {(draft.schedules ?? []).map((s, i) => (
                    <ScheduleEditor
                      // biome-ignore lint/suspicious/noArrayIndexKey: schedules have no ids until they are created
                      key={i}
                      s={s}
                      index={i}
                      disabled={!pending}
                      onChange={(n) =>
                        set(
                          'schedules',
                          draft.schedules!.map((x, j) => (j === i ? n : x)),
                        )
                      }
                      onRemove={() =>
                        set(
                          'schedules',
                          draft.schedules!.filter((_, j) => j !== i),
                        )
                      }
                    />
                  ))}
                </div>
              )}
              {(isNew || draft.limits) && (
                <div className="grid grid-cols-2 gap-3">
                  {(['maxTokensPerDay', 'maxCostUsdPerDay'] as const).map((k) => (
                    <Field key={k} id={`pp-${k}`} label={k === 'maxTokensPerDay' ? 'Tokens a day' : 'Dollars a day'}>
                      <Input
                        id={`pp-${k}`}
                        type="number"
                        min={0}
                        value={draft.limits?.[k] ?? ''}
                        placeholder="Deployment default"
                        disabled={!pending}
                        onChange={(e) => {
                          const n = e.target.value === '' ? undefined : Number(e.target.value)
                          const { [k]: _old, ...rest } = draft.limits ?? {}
                          const next = n && n > 0 ? { ...rest, [k]: n } : rest
                          set('limits', Object.keys(next).length ? next : undefined)
                        }}
                      />
                    </Field>
                  ))}
                </div>
              )}
              {list('integrations', 'an admin connects these after approval, on the employee’s page')}
            </section>
          )}
        </div>

        <aside
          className="shrink-0 border-t bg-level-1 px-4 py-4 text-mini md:w-[280px] md:border-t-0 md:border-l"
          data-testid="proposal-side"
        >
          <dl className="flex flex-col gap-3">
            <Prop label="State">
              <span className="inline-flex items-center gap-1.5">
                <StateIcon state={p.state} />
                {STATE[p.state].label}
              </span>
            </Prop>
            <Prop label="Type">{typeLabel(p.type)}</Prop>
            {p.target && (
              <Prop label="Employee">
                <Link to={`/employees/${p.target.id}`} className="hover:underline">
                  {p.target.name}
                </Link>
              </Prop>
            )}
            <Prop label="Asked by">
              <span className="inline-flex items-center gap-1.5">
                <PersonAvatar name={p.requester.name} />
                {p.requester.name}
                <span className="text-fg-quaternary">({p.requesterAccess})</span>
              </span>
            </Prop>
            <Prop label="Drafted by">
              <span className="inline-flex items-center gap-1.5">
                <EmployeeAvatar name={p.proposedBy.employee.name} id={p.proposedBy.employee.id} />
                {p.proposedBy.system ? (
                  <Link to={`/employees/${p.proposedBy.employee.id}#housekeeping`} className="hover:underline">
                    {p.proposedBy.system === 'dreaming' ? 'Dreaming' : 'The housekeeping review'}, for{' '}
                    {p.proposedBy.employee.name}
                  </Link>
                ) : (
                  <Link to={`/sessions/${p.proposedBy.sessionId}`} className="hover:underline">
                    {p.proposedBy.employee.name}
                  </Link>
                )}
              </span>
            </Prop>
            <Prop label="Proposed">{timeAgo(p.createdAt)}</Prop>
            {p.decidedAt && <Prop label="Decided">{timeAgo(p.decidedAt)}</Prop>}
          </dl>
        </aside>
      </div>

      <Dialog open={rejecting} onOpenChange={(o) => !busy && setRejecting(o)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-title1">Reject this proposal</DialogTitle>
            <DialogDescription className="text-mini text-fg-tertiary">
              {p.proposedBy.employee.name} hears your note and tells {p.requester.name}, and can offer a revised one.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label="Why"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            placeholder="We already have something for this…"
            autoFocus
          />
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setRejecting(false)} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" variant="destructive" onClick={reject} disabled={busy || !note.trim()}>
              Reject
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  )
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-micro text-fg-tertiary">{label}</dt>
      <dd className="min-w-0 text-fg-secondary">{children}</dd>
    </div>
  )
}

/** "Proposals · N waiting", for Settings → Employees (admins). */
export function ProposalsLink() {
  const pending = useLoad((a) => a.proposals({ state: 'pending' }), [])
  const n = pending.data?.items.length ?? 0
  return (
    <Link to="/proposals" className="flex items-center gap-1.5 px-1 py-1 text-micro text-fg-tertiary hover:text-foreground">
      <Stamp className="size-3.5" />
      Proposals
      {n > 0 && <span className="ml-auto rounded-sm bg-level-3 px-1.5 text-tiny text-foreground">{n}</span>}
    </Link>
  )
}
