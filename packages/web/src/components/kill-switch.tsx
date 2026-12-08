import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/knowledge-ui.tsx'
import { useApi } from '@/lib/api.tsx'

/**
 * The kill switch's confirmation: pausing every employee is one click away in the command menu and in
 * Settings, so it always asks first. `ask()` opens it; render `dialog` once.
 */
export function usePauseAll(onDone?: () => void) {
  const api = useApi()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => !busy && setOpen(o)}
      title="Pause all employees?"
      description="Every run stops after the step it’s on, and model calls and container jobs in progress are aborted. Nothing is lost: resuming queues the runs again."
      confirm="Pause all"
      busy={busy}
      onConfirm={async () => {
        setBusy(true)
        try {
          await api.pauseAll()
          toast('All employees paused', { description: 'Runs stop at their next step boundary.' })
          onDone?.()
        } catch (e) {
          toast('Couldn’t pause the employees', { description: e instanceof Error ? e.message : String(e) })
        } finally {
          setBusy(false)
          setOpen(false)
        }
      }}
    />
  )
  return { ask: () => setOpen(true), dialog }
}
