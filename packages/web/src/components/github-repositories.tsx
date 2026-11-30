import type { IntegrationSetupStatus, SetupStep } from '@mp/api'
import { CircleAlert, CircleCheck } from 'lucide-react'
import { useState } from 'react'
import { Link as RouterLink } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { useApi } from '@/lib/api.tsx'

/** One repository of the GitHub setup's check (packages/server/src/setup/github.ts). */
export interface GithubRepoRow {
  id: string
  path: string
  webUrl: string | null
  added: { projectId: string; name: string; linked: boolean } | null
  role: string
  defaultBranch: string | null
  protected: boolean | null
  warnings: string[]
}

/**
 * The GitHub repositories the employee's account reaches (the check's most recently pushed ones):
 * role, branch protection, and whether each is one of its harness projects yet. Admins pick some
 * and add them ("Add selected"): a harness project per repository, with the employee as a member.
 * One the harness already has is only linked.
 */
export function GithubRepositories({
  employeeId,
  step,
  admin,
  canAdd,
  onChange,
}: {
  employeeId: string
  step: SetupStep
  admin: boolean
  /** Whether the server offers `add-projects` now. */
  canAdd: boolean
  onChange(next: IntegrationSetupStatus): void
}) {
  const api = useApi()
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const rows = (Array.isArray(step.data?.repositories) ? step.data.repositories : []) as unknown as GithubRepoRow[]
  if (!rows.length) return null
  const editable = admin && canAdd
  const add = async () => {
    setBusy(true)
    try {
      const r = await api.integrationAction(employeeId, 'github', 'add-projects', { projects: [...picked] })
      toast(r.message)
      setPicked(new Set())
      onChange(r.integration)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-md border" data-testid="github-repositories">
        {rows.map((r) => (
          <div key={r.id} className="flex items-start gap-2 border-b px-2.5 py-1.5 last:border-b-0" data-testid="github-repo">
            {editable && !r.added?.linked && (
              <Checkbox
                className="mt-0.5"
                aria-label={`Select ${r.path}`}
                checked={picked.has(r.path)}
                onCheckedChange={(v) =>
                  setPicked((p) => {
                    const next = new Set(p)
                    if (v) next.add(r.path)
                    else next.delete(r.path)
                    return next
                  })
                }
              />
            )}
            {r.warnings.length ? (
              <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-[var(--orange)]" />
            ) : (
              <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-[var(--green)]" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                {r.webUrl ? (
                  <a
                    href={r.webUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="truncate font-mono text-micro text-fg-secondary hover:underline"
                  >
                    {r.path}
                  </a>
                ) : (
                  <span className="truncate font-mono text-micro text-fg-secondary">{r.path}</span>
                )}
                <span className="shrink-0 text-micro text-fg-quaternary">{r.role}</span>
                {r.added && (
                  <RouterLink
                    to={`/projects/${r.added.projectId}`}
                    className="ml-auto shrink-0 text-micro text-[#828fff] hover:underline"
                  >
                    {r.added.linked ? 'Added' : `In ${r.added.name}`}
                  </RouterLink>
                )}
              </div>
              {r.warnings.map((w) => (
                <p key={w} className="text-micro text-[var(--orange)]">
                  {w}
                </p>
              ))}
            </div>
          </div>
        ))}
      </div>
      {editable && (
        <div>
          <Button size="sm" disabled={!picked.size || busy} onClick={add}>
            {busy ? 'Adding…' : `Add selected${picked.size ? ` (${picked.size})` : ''}`}
          </Button>
        </div>
      )}
    </div>
  )
}
