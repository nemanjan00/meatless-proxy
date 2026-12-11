import type { ApiRecord } from '@mp/api'
import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { SectionTitle } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { useApi } from '@/lib/api.tsx'
import { cn } from '@/lib/utils.ts'

/** The harness's default (@mp/git DEFAULT_BRANCH_PATTERN). */
export const DEFAULT_BRANCH_PATTERN = 'mp/{employee}/{slug}'
/** Names that are valid docker tags too (@mp/git DOCKER_SAFE_BRANCH_PATTERN). */
export const DOCKER_SAFE_BRANCH_PATTERN = 'mp-{employee}_{slug}'

const PRESETS = [
  { label: 'Default', pattern: DEFAULT_BRANCH_PATTERN },
  { label: 'Docker-tag safe', pattern: DOCKER_SAFE_BRANCH_PATTERN },
]

/** An example branch name for a pattern. */
export const branchExample = (pattern: string) =>
  (pattern || DEFAULT_BRANCH_PATTERN).replace('{employee}', 'ana').replace('{slug}', 'fix-login')

/**
 * How employees name their branches in a project's repositories (docs/spec.md#branches). The server checks the
 * pattern: it must name the employee before the slug, followed by /, _, . or -, so whose a branch is stays provable.
 */
export function BranchPatternSection({
  project,
  onSaved,
  className,
}: {
  project: ApiRecord<Record<string, unknown>>
  onSaved(next: ApiRecord<Record<string, unknown>>): void
  className?: string
}) {
  const api = useApi()
  const stored = typeof project.data.branchPattern === 'string' ? project.data.branchPattern : ''
  const [value, setValue] = useState(stored || DEFAULT_BRANCH_PATTERN)
  const [saving, setSaving] = useState(false)
  useEffect(() => setValue(stored || DEFAULT_BRANCH_PATTERN), [stored])
  const current = stored || DEFAULT_BRANCH_PATTERN
  const dirty = value.trim() !== current

  const save = async () => {
    setSaving(true)
    try {
      const next = value.trim() === DEFAULT_BRANCH_PATTERN ? null : value.trim()
      const r = await api.updateRecord('project', project.id, { branchPattern: next } as never, project.version)
      onSaved(r)
      toast('Branch names saved', { description: 'New checkouts use them; existing branches keep their names.' })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className={className} data-testid="branch-pattern">
      <SectionTitle className="mb-1">Branch names</SectionTitle>
      <p className="mb-2 text-mini text-fg-tertiary">
        How employees name their branches here, with <code className="font-mono">{'{employee}'}</code> and{' '}
        <code className="font-mono">{'{slug}'}</code>. If CI uses the branch as a docker tag, avoid <code>/</code>.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Branch pattern"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty && !saving) void save()
          }}
          className="h-8 min-w-0 flex-1 font-mono text-mini"
        />
        <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
          Save
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {PRESETS.map((p) => (
          <Button
            key={p.pattern}
            size="sm"
            variant="ghost"
            className={cn('h-6 px-2 text-micro', value.trim() === p.pattern && 'bg-secondary text-foreground')}
            onClick={() => setValue(p.pattern)}
          >
            {p.label}
          </Button>
        ))}
        <span className="ml-auto flex min-w-0 items-center gap-1 text-micro text-fg-quaternary">
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate font-mono" data-testid="branch-example">
            {branchExample(value.trim())}
          </span>
        </span>
      </div>
    </section>
  )
}
