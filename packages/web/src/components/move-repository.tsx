import { ApiRequestError, type PromoteRepositoryBody } from '@mp/api'
import { type FormEvent, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { useApi } from '@/lib/api.tsx'

const errorText = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : String(e))

/**
 * "Move to GitLab/GitHub": the harness creates the repository there with the deployment's token, pushes every branch and
 * tag, and the project switches to it. Apps built from it keep their releases. Admins, the project's owners and leads,
 * and the owner of an app built from it.
 */
export function MoveRepositoryDialog({
  projectId,
  slug,
  open,
  onOpenChange,
  onMoved,
}: {
  projectId: string
  slug: string
  open: boolean
  onOpenChange(open: boolean): void
  onMoved(): void
}) {
  const api = useApi()
  const [host, setHost] = useState<PromoteRepositoryBody['host']>('gitlab')
  const [namespace, setNamespace] = useState('')
  const [name, setName] = useState(slug)
  const [visibility, setVisibility] = useState<PromoteRepositoryBody['visibility']>('private')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!namespace.trim()) return setError(host === 'gitlab' ? 'Give the group (or user).' : 'Give the organisation (or user).')
    setBusy(true)
    setError(null)
    try {
      const r = await api.promoteRepository(projectId, {
        host,
        namespace: namespace.trim(),
        ...(name.trim() && name.trim() !== slug ? { name: name.trim() } : {}),
        visibility,
      })
      toast(`Moved: ${r.branches.length} branch${r.branches.length === 1 ? '' : 'es'} pushed`, { description: r.webUrl })
      onOpenChange(false)
      onMoved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="gap-4 sm:max-w-[520px]" data-testid="move-repository-dialog">
        <DialogHeader>
          <DialogTitle className="text-title1">Move to GitLab or GitHub</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            The repository is created there with the deployment's token, every branch and tag is pushed, and the project switches
            to it. Employees then work on their own branches and merge requests there. The local copy stays read-only until an
            admin removes it; apps keep running and deploy from the new host.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
          <div className="flex flex-wrap gap-3 text-micro">
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-secondary">Host</span>
              <Select value={host} onValueChange={(v) => setHost(v as PromoteRepositoryBody['host'])}>
                <SelectTrigger size="sm" className="h-9 w-36 text-small" aria-label="Host">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="gitlab">GitLab</SelectItem>
                  <SelectItem value="github">GitHub</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-secondary">Visibility</span>
              <Select value={visibility} onValueChange={(v) => setVisibility(v as PromoteRepositoryBody['visibility'])}>
                <SelectTrigger size="sm" className="h-9 w-36 text-small" aria-label="Visibility">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="private">Private</SelectItem>
                  <SelectItem value="internal">Internal</SelectItem>
                  <SelectItem value="public">Public</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-col gap-1 text-micro">
            <label htmlFor="mr-namespace" className="font-medium text-fg-secondary">
              {host === 'gitlab' ? 'Group or user' : 'Organisation or user'}
            </label>
            <Input
              id="mr-namespace"
              value={namespace}
              onChange={(e) => setNamespace(e.target.value)}
              autoFocus
              className="font-mono text-small"
              placeholder={host === 'gitlab' ? 'acme/tools' : 'acme'}
            />
          </div>
          <div className="flex flex-col gap-1 text-micro">
            <label htmlFor="mr-name" className="font-medium text-fg-secondary">
              Repository name
            </label>
            <Input id="mr-name" value={name} onChange={(e) => setName(e.target.value)} className="font-mono text-small" />
          </div>
          {error && (
            <p role="alert" className="text-micro text-[var(--red)]">
              {error}
            </p>
          )}
          <DialogFooter className="pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? 'Moving…' : 'Create and move'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
