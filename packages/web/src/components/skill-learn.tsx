import type { ProposalDetail, SkillLearnPayload } from '@mp/api'
import { GraduationCap } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Page, SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi } from '@/lib/api.tsx'
import { Can } from '@/lib/auth.tsx'
import { timeAgo } from '@/lib/format.ts'
import { lineDiff } from '@/lib/line-diff.ts'
import { cn } from '@/lib/utils.ts'

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-micro text-fg-tertiary">
        {label}
      </label>
      {children}
    </div>
  )
}

/** What approving changes in the skill's text, line by line. */
function Changes({ from, to }: { from: string; to: string }) {
  return (
    <pre
      className="max-h-[420px] overflow-auto rounded-lg border bg-level-2 py-2 font-mono text-micro whitespace-pre-wrap"
      data-testid="skill-diff"
    >
      {lineDiff(from, to).map((l, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: lines have no ids of their own
          key={i}
          className={cn(
            'px-3',
            l.op === 'add' && 'bg-[var(--green)]/10 text-[var(--green)]',
            l.op === 'remove' && 'bg-[var(--red)]/10 text-[var(--red)]',
          )}
        >
          {l.op === 'add' ? '+ ' : l.op === 'remove' ? '- ' : '  '}
          {l.text}
        </div>
      ))}
    </pre>
  )
}

/**
 * `/proposals/:id` for `skill.learn`: a method the housekeeping review learned from an employee's work, as a new
 * skill or new text for one. The admin edits the text, sees what it came from, and approves or rejects it.
 */
export function SkillLearnProposal({ p, reload }: { p: ProposalDetail; reload(): void }) {
  const api = useApi()
  const payload = p.payload as unknown as SkillLearnPayload
  const [draft, setDraft] = useState(payload)
  const [busy, setBusy] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const pending = p.state === 'pending'
  const isNew = payload.op === 'create'
  const current = p.skillLearn?.current
  const skillId = p.skillLearn?.skillId
  const set = (patch: Partial<SkillLearnPayload>) => setDraft((d) => ({ ...d, ...patch }))
  const complete = !!draft.name.trim() && !!draft.description.trim() && !!draft.body.trim()

  const act = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await fn()
      reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const approve = () =>
    act(async () => {
      const r = await api.approveProposal(p.id, { payload: draft })
      toast(r.applied ? 'Approved' : 'Already approved', { description: `Employees can use ${draft.name} from now on.` })
    })
  const reject = () =>
    act(async () => {
      await api.rejectProposal(p.id, note.trim())
      setRejecting(false)
      toast('Rejected', { description: 'The review won’t draft it again soon.' })
    })

  return (
    <Page
      title={p.title}
      icon={<GraduationCap />}
      actions={
        <Can need="admin">
          {pending && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setRejecting(true)} disabled={busy}>
                Reject
              </Button>
              <Button
                size="sm"
                onClick={approve}
                disabled={busy || !complete || current?.changed === true}
                data-testid="approve-proposal"
              >
                {busy ? 'Saving…' : isNew ? 'Approve and add' : 'Approve change'}
              </Button>
            </>
          )}
        </Can>
      }
    >
      <div className="mx-auto flex w-full max-w-[720px] min-w-0 flex-col gap-5 px-6 py-6" data-testid="skill-learn">
        <p className="text-regular text-fg-secondary">{payload.reason}</p>
        <p className="flex items-start gap-1.5 text-micro text-fg-tertiary">
          <EmployeeAvatar name={p.proposedBy.employee.name} className="mt-px size-3.5" />
          <span>
            Learned from{' '}
            <Link to={`/employees/${p.proposedBy.employee.id}#housekeeping`} className="hover:underline">
              {p.proposedBy.employee.name}
            </Link>
            ’s work · {timeAgo(p.createdAt)} · for every employee
            {p.skillLearn?.project ? ` in work on ${p.skillLearn.project.name}` : ', company-wide'}
          </span>
        </p>
        {!pending && (
          <div className="rounded-lg border px-3 py-2 text-mini" data-testid="proposal-outcome">
            {p.state === 'approved' ? 'Approved' : p.state === 'rejected' ? 'Rejected' : 'Being applied'} by{' '}
            {p.decidedBy?.name ?? 'an admin'} {timeAgo(p.decidedAt)}
            {p.note ? `: ${p.note}` : '.'}{' '}
            {skillId && (
              <Link to={`/skills/${skillId}`} className="text-[#828fff] hover:underline">
                Open the skill
              </Link>
            )}
          </div>
        )}
        {pending && current?.changed && (
          <p className="rounded-lg border px-3 py-2 text-mini text-fg-secondary" data-testid="skill-changed">
            Someone changed{' '}
            <Link to={`/skills/${payload.skillId}`} className="text-[#828fff] hover:underline">
              this skill
            </Link>{' '}
            after this was drafted, so it can’t be approved: it would undo their change. Edit the skill by hand, or reject this.
          </p>
        )}
        {(error || p.error) && (
          <p role="alert" className="rounded-lg border border-[var(--red)]/40 px-3 py-2 text-mini text-[var(--red)]">
            {error ?? `The last approval failed: ${p.error}`}
          </p>
        )}
        <section className="flex flex-col gap-2" data-testid="skill-evidence">
          <SectionTitle>What it came from</SectionTitle>
          {payload.evidence.map((e) => (
            <div key={`${e.at}:${e.text}:${e.quote}`} className="flex flex-col gap-0.5 rounded-lg border px-3 py-2 text-mini">
              <span className="block text-micro text-fg-tertiary first-letter:uppercase">
                {e.text}
                {e.where ? ` in ${e.where}` : ''} · {timeAgo(e.at)}
                {(e.sessionId || e.memoryId) && (
                  <>
                    {' · '}
                    <Link
                      to={e.sessionId ? `/sessions/${e.sessionId}` : `/memory/${e.memoryId}`}
                      className="text-[#828fff] hover:underline"
                    >
                      {e.sessionId ? 'Open the session' : 'Open the memory'}
                    </Link>
                  </>
                )}
              </span>
              {e.quote && <span className="text-fg-secondary">{e.quote}</span>}
            </div>
          ))}
        </section>
        {current && pending && (
          <section className="flex flex-col gap-2">
            <SectionTitle>What changes</SectionTitle>
            <Changes from={current.body} to={draft.body} />
          </section>
        )}
        <section className="flex flex-col gap-3">
          <SectionTitle>The skill</SectionTitle>
          <Field id="sl-name" label="Name">
            <Input
              id="sl-name"
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
              disabled={!pending || !isNew}
              className="font-mono text-micro"
            />
          </Field>
          <Field id="sl-description" label="Description">
            <Input
              id="sl-description"
              value={draft.description}
              onChange={(e) => set({ description: e.target.value })}
              disabled={!pending}
            />
          </Field>
          <Field id="sl-when" label="When to use it">
            <Input
              id="sl-when"
              value={draft.whenToUse ?? ''}
              onChange={(e) => set({ whenToUse: e.target.value })}
              disabled={!pending}
            />
          </Field>
          <Field id="sl-body" label="Instructions">
            <Textarea
              id="sl-body"
              value={draft.body}
              onChange={(e) => set({ body: e.target.value })}
              rows={18}
              disabled={!pending}
              className="font-mono text-micro"
            />
          </Field>
        </section>
      </div>
      <Dialog open={rejecting} onOpenChange={(o) => !busy && setRejecting(o)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-title1">Reject this skill</DialogTitle>
            <DialogDescription className="text-mini text-fg-tertiary">
              Say why: the next reviews read it, so they don’t draft the same thing again.
            </DialogDescription>
          </DialogHeader>
          <Textarea aria-label="Why" value={note} onChange={(e) => setNote(e.target.value)} rows={3} autoFocus />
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
