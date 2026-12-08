import type { MemoryCleanupEdit, MemoryCleanupPayload, ProposalDetail } from '@mp/api'
import { Archive, Moon, PencilLine, StickyNote } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Page, SectionTitle } from '@/components/page.tsx'
import { EmployeeAvatar } from '@/components/people.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi } from '@/lib/api.tsx'
import { Can } from '@/lib/auth.tsx'
import { timeAgo } from '@/lib/format.ts'

const FINDING: Record<MemoryCleanupEdit['finding'], string> = {
  duplicate: 'Duplicate',
  superseded: 'Superseded',
  conflict: 'Conflict',
  overbroad: 'Over-broad rule',
}
const OP: Record<MemoryCleanupEdit['op'], { icon: typeof Archive; label: string }> = {
  archive: { icon: Archive, label: 'Archive it' },
  update: { icon: PencilLine, label: 'Rewrite it' },
  note: { icon: StickyNote, label: 'Look at it' },
}

/** A memory as the cleanup shows it, linked to the Memory page. */
function MemoryLine({ id, p }: { id: string; p: ProposalDetail }) {
  const m = p.memoryCleanup?.memories[id]
  if (!m) return <span className="text-fg-quaternary">{id} (gone)</span>
  return (
    <Link to={`/memory/${id}`} className="hover:underline">
      <span className={m.archived ? 'text-fg-tertiary line-through' : 'text-fg-secondary'}>{m.summary}</span>
      <span className="ml-1.5 text-micro text-fg-quaternary">{m.kind}</span>
    </Link>
  )
}

/**
 * `/proposals/:id` for `memory.cleanup`: dreaming's memory edits that need an admin. Each edit can be left
 * out; approving applies the ones kept, each with its reason as the memory's correction note. Archiving is
 * undone from the Memory page (Restore).
 */
export function MemoryCleanupProposal({ p, reload }: { p: ProposalDetail; reload(): void }) {
  const api = useApi()
  const payload = p.payload as unknown as MemoryCleanupPayload
  const edits = payload.edits ?? []
  const [keep, setKeep] = useState<boolean[]>(() => edits.map(() => true))
  const [busy, setBusy] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const pending = p.state === 'pending'
  const kept = edits.filter((_, i) => keep[i])

  const approve = async () => {
    if (busy || !kept.length) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.approveProposal(p.id, { payload: { ...payload, edits: kept } })
      toast(r.applied ? 'Approved' : 'Already approved', { description: `${kept.length} memory edit(s) applied.` })
      reload()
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
      toast('Rejected', { description: 'The memories stay as they are.' })
      setRejecting(false)
      reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Page
      title={p.title}
      icon={<Moon />}
      actions={
        <Can need="admin">
          {pending && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setRejecting(true)} disabled={busy}>
                Reject
              </Button>
              <Button size="sm" onClick={approve} disabled={busy || !kept.length} data-testid="approve-proposal">
                {busy ? 'Applying…' : `Apply ${kept.length} of ${edits.length}`}
              </Button>
            </>
          )}
        </Can>
      }
    >
      <div className="mx-auto flex w-full max-w-[720px] min-w-0 flex-col gap-5 px-6 py-6" data-testid="memory-cleanup">
        {p.summary && <p className="text-regular text-fg-secondary">{p.summary}</p>}
        <p className="flex items-center gap-1.5 text-micro text-fg-tertiary">
          <EmployeeAvatar name={p.proposedBy.employee.name} className="size-3.5" />
          Dreaming drafted it for{' '}
          <Link to={`/employees/${p.proposedBy.employee.id}#housekeeping`} className="hover:underline">
            {p.proposedBy.employee.name}
          </Link>{' '}
          {timeAgo(p.createdAt)}.
        </p>
        {p.state !== 'pending' && (
          <div className="rounded-lg border px-3 py-2 text-mini" data-testid="proposal-outcome">
            {p.state === 'approved' ? 'Approved' : p.state === 'rejected' ? 'Rejected' : 'Being applied'} by{' '}
            {p.decidedBy?.name ?? 'an admin'} {timeAgo(p.decidedAt)}
            {p.note ? `: ${p.note}` : '.'}
          </div>
        )}
        {(error || p.error) && (
          <p role="alert" className="rounded-lg border border-[var(--red)]/40 px-3 py-2 text-mini text-[var(--red)]">
            {error ?? `The last approval failed: ${p.error}`}
          </p>
        )}
        <section className="flex flex-col gap-2">
          <SectionTitle>Edits</SectionTitle>
          {edits.map((e, i) => {
            const op = OP[e.op]
            const Icon = op.icon
            return (
              <label
                // biome-ignore lint/suspicious/noArrayIndexKey: edits have no ids of their own
                key={i}
                htmlFor={`cleanup-${i}`}
                className="flex items-start gap-3 rounded-lg border px-3 py-2"
                data-testid="cleanup-edit"
              >
                <Checkbox
                  id={`cleanup-${i}`}
                  className="mt-0.5"
                  checked={keep[i]}
                  disabled={!pending}
                  onCheckedChange={(v) => setKeep((k) => k.map((x, j) => (j === i ? v === true : x)))}
                  aria-label={`Apply: ${op.label}`}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1 text-mini">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-level-3 px-1.5 py-px text-micro">{FINDING[e.finding]}</span>
                    <span className="inline-flex items-center gap-1 text-micro text-fg-tertiary">
                      <Icon className="size-3" />
                      {op.label}
                    </span>
                    {e.confidence && <span className="text-micro text-fg-quaternary">{e.confidence} confidence</span>}
                  </div>
                  <MemoryLine id={e.memoryId} p={p} />
                  {e.op === 'update' && (
                    <div className="rounded-md bg-level-2 px-2 py-1 text-micro text-fg-secondary">
                      {e.summary && <div>Summary → {e.summary}</div>}
                      {e.content && <div className="whitespace-pre-wrap">Details → {e.content}</div>}
                      {e.kind && <div>Kind → {e.kind}</div>}
                    </div>
                  )}
                  {e.replacedBy && (
                    <div className="text-micro text-fg-tertiary">
                      Replaced by <MemoryLine id={e.replacedBy} p={p} />
                    </div>
                  )}
                  {!!e.related?.length && (
                    <div className="text-micro text-fg-tertiary">
                      Against{' '}
                      {e.related.map((r) => (
                        <span key={r} className="mr-2">
                          <MemoryLine id={r} p={p} />
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="text-micro text-fg-tertiary">{e.reason}</p>
                </div>
              </label>
            )
          })}
        </section>
      </div>
      <Dialog open={rejecting} onOpenChange={(o) => !busy && setRejecting(o)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-title1">Reject this cleanup</DialogTitle>
            <DialogDescription className="text-mini text-fg-tertiary">
              The memories stay as they are. Dreaming leaves them alone until they change.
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
