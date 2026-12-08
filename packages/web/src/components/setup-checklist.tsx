import { ChevronRight, CircleCheck, CircleDashed, ListChecks, X } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.tsx'
import { Progress } from '@/components/ui/progress.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { cn } from '@/lib/utils.ts'

/**
 * The first-run checklist on Now (docs/spec.md#first-run-checklist), for admins of an empty or half-set-up
 * deployment: create an employee, connect a system, add people, set limits and pricing, send a first message.
 * Each step ticks itself off from real state (the server checks) and links to the guided setup for it. Hidden once
 * complete, or when this admin dismisses it.
 */
export function SetupChecklistCard({ className }: { className?: string }) {
  const api = useApi()
  const admin = useAuth().can('admin')
  const list = useLoad((a) => (admin ? a.setupChecklist().catch(() => null) : Promise.resolve(null)), [admin])
  const [busy, setBusy] = useState(false)
  const c = list.data
  if (!c || c.complete || c.dismissed) return null
  const dismiss = async () => {
    setBusy(true)
    try {
      list.setData(await api.setSetupChecklist({ dismissed: true }))
      toast('Checklist hidden', { description: 'Each step’s guided setup stays where it was.' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section
      id="setup"
      className={cn('scroll-mt-4 rounded-xl border bg-card p-4', className)}
      aria-labelledby="setup-title"
      data-testid="setup-checklist"
    >
      <div className="mb-3 flex items-center gap-2">
        <ListChecks className="size-4 text-fg-tertiary" />
        <h2 id="setup-title" className="font-medium text-foreground">
          Finish setting up
        </h2>
        <span className="text-micro text-fg-tertiary tabular-nums">
          {c.done} of {c.total}
        </span>
        <Progress value={(c.done / c.total) * 100} className="ml-2 h-1 w-24 max-sm:hidden" />
        <Button variant="ghost" size="xs" className="ml-auto text-fg-tertiary" onClick={dismiss} disabled={busy}>
          <X /> Dismiss
        </Button>
      </div>
      <ol className="flex flex-col">
        {c.steps.map((s) => (
          <li key={s.id} data-testid={`setup-step-${s.id}`} data-done={s.done || undefined}>
            <Link to={s.href} className="group flex min-h-10 items-center gap-3 rounded-md px-2 py-1.5 hover:bg-secondary">
              {s.done ? (
                <CircleCheck className="size-4 shrink-0 text-[var(--status-completed)]" aria-label="Done" />
              ) : (
                <CircleDashed className="size-4 shrink-0 text-fg-quaternary" aria-label="To do" />
              )}
              <span className="min-w-0 flex-1">
                <span className={cn('block text-mini', s.done ? 'text-fg-tertiary line-through' : 'text-fg-secondary')}>
                  {s.title}
                </span>
                <span className="block text-micro text-fg-quaternary">{s.detail}</span>
              </span>
              {!s.done && <ChevronRight className="size-4 shrink-0 text-fg-quaternary group-hover:text-foreground" />}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  )
}
