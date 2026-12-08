import type { RepoReadme } from '@mp/api'
import { BookOpen, ChevronRight, ExternalLink } from 'lucide-react'
import { useState } from 'react'
import { CodeView } from '@/components/code-view.tsx'
import { Markdown } from '@/components/markdown.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useLoad } from '@/lib/api.tsx'
import { isRelativeLink, resolvePath } from '@/lib/files.ts'
import { cn } from '@/lib/utils.ts'

/** How tall a README is shown folded (it opens to its full height with "Show more"). */
const FOLDED_PX = 420

/**
 * A relative link or image of a README, resolved against the repository at the README's branch: a link to
 * the file's page on the host, an image to its bytes. A local repository has no pages: such links are text.
 */
export function readmeUrl(
  readme: Pick<RepoReadme, 'path' | 'blobBase' | 'rawBase'>,
  url: string,
  kind: 'link' | 'image',
): string | null {
  if (!isRelativeLink(url)) return url
  const base = kind === 'image' ? readme.rawBase : readme.blobBase
  if (!base) return null
  const m = /^([^?#]*)(.*)$/.exec(url)!
  const dir = `/${readme.path}`.slice(0, `/${readme.path}`.lastIndexOf('/')) || '/'
  // `/docs/x.md` in a README is the repository's root, as the hosts render it.
  const path = resolvePath(m[1]!.startsWith('/') ? '/' : dir, m[1]!)
  const encoded = path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(safeDecode(s)))
    .join('/')
  return `${base}/${encoded}${m[2] ?? ''}`
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * The README of a project's repository at its default branch, rendered like the project's own document,
 * folded to a few screens with "Show more", with a link to the file on its host. Nothing at all when the
 * repository has none (or it can't be read).
 */
export function ProjectReadme({ projectId, className }: { projectId: string; className?: string }) {
  const res = useLoad((a) => a.projectReadme(projectId).catch(() => null), [projectId])
  const [open, setOpen] = useState(true)
  const [full, setFull] = useState(false)
  const readme = res.data?.readme
  if (!readme?.content.trim()) return null
  const long = readme.content.length > 2500 || readme.content.split('\n').length > 50
  return (
    <section className={className} data-testid="project-readme" aria-labelledby="project-readme-title">
      <div className="mb-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex min-w-0 items-center gap-1.5 text-micro text-fg-tertiary hover:text-foreground"
        >
          <ChevronRight className={cn('size-3 transition-quick', open && 'rotate-90')} />
          <BookOpen className="size-3.5" aria-hidden />
          <span id="project-readme-title" className="font-medium text-fg-secondary">
            {readme.path}
          </span>
          <span className="truncate font-mono text-fg-quaternary">{readme.ref}</span>
        </button>
        {readme.webUrl ? (
          <a
            href={readme.webUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="ml-auto flex shrink-0 items-center gap-1 text-micro text-fg-tertiary hover:text-foreground"
            data-testid="readme-link"
          >
            View in repository <ExternalLink className="size-3" />
          </a>
        ) : readme.source === 'local' ? (
          <a href="#local-repo-title" className="ml-auto shrink-0 text-micro text-fg-tertiary hover:text-foreground">
            Repository below
          </a>
        ) : null}
      </div>
      {open && (
        <div className="relative rounded-xl border bg-level-1">
          <div
            className="overflow-hidden px-5 py-4 md:px-7 md:py-6"
            style={long && !full ? { maxHeight: FOLDED_PX } : undefined}
            data-testid="readme-body"
          >
            {readme.format === 'markdown' ? (
              <Markdown
                text={readme.content}
                resolveUrl={(u, k) => readmeUrl(readme, u, k)}
                highlightCode
                className="prose-flush"
              />
            ) : (
              <CodeView text={readme.content} lang="text" wrap className="border-0 bg-transparent" label="README" />
            )}
            {readme.truncated && <p className="mt-4 text-micro text-fg-quaternary">The README is cut here: it is long.</p>}
          </div>
          {long && (
            <div
              className={cn(
                'flex justify-center rounded-b-xl pt-8 pb-3',
                !full &&
                  'absolute inset-x-0 bottom-0 bg-gradient-to-t from-[var(--bg-level-1)] via-[var(--bg-level-1)]/90 to-transparent',
              )}
            >
              <Button variant="secondary" size="xs" onClick={() => setFull(!full)} data-testid="readme-more">
                {full ? 'Show less' : 'Show more'}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
