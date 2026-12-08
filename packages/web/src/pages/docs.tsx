import { docAnchor } from '@mp/api'
import { BookText } from 'lucide-react'
import { Children, isValidElement, type ReactNode, useEffect } from 'react'
import Md from 'react-markdown'
import { NavLink, useLocation, useParams } from 'react-router'
import remarkGfm from 'remark-gfm'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { ChatLink } from '@/components/links.tsx'
import { Page } from '@/components/page.tsx'
import { useLoad } from '@/lib/api.tsx'
import { cn } from '@/lib/utils.ts'

/** The plain text of rendered markdown children (for a heading's anchor). */
function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((c) =>
      typeof c === 'string' || typeof c === 'number'
        ? String(c)
        : isValidElement(c)
          ? textOf((c.props as { children?: ReactNode }).children)
          : '',
    )
    .join('')
}

/** Links between the docs (`spec.md#runs`, `../docs/setup.md`) open on the Docs page; others stay as they are. */
export function docHref(url: string): string {
  if (url.startsWith('#') || url.startsWith('/') || /^https?:/.test(url)) return url
  const m = /^(?:\.\.?\/)*(?:docs\/)?([A-Za-z0-9_-]+)\.md(#.*)?$/.exec(url)
  if (m) return `/docs/${m[1]!.toLowerCase()}${m[2] ?? ''}`
  return ''
}

/** A document, with GitHub-style heading anchors (the same the assistant's search links to). */
function DocBody({ text }: { text: string }) {
  const seen = new Map<string, number>()
  const heading =
    (Tag: 'h1' | 'h2' | 'h3' | 'h4') =>
    ({ children }: { children?: ReactNode }) => {
      let id = docAnchor(textOf(children))
      const n = seen.get(id) ?? 0
      seen.set(id, n + 1)
      if (n) id = `${id}-${n}`
      return (
        <Tag id={id} className="scroll-mt-4">
          {children}
        </Tag>
      )
    }
  return (
    <div className="prose-doc [&_pre]:overflow-x-auto [&_table]:block [&_table]:overflow-x-auto">
      <Md
        remarkPlugins={[remarkGfm]}
        urlTransform={docHref}
        components={{
          h1: heading('h1'),
          h2: heading('h2'),
          h3: heading('h3'),
          h4: heading('h4'),
          a: ({ href = '', children }) =>
            href.startsWith('#') ? (
              <a href={href} className="doc-link">
                {children}
              </a>
            ) : (
              <ChatLink href={href}>{children}</ChatLink>
            ),
        }}
      >
        {text}
      </Md>
    </div>
  )
}

/**
 * The documentation shipped with this deployment (`GET /api/docs`): the spec, the setup guide, how
 * employees behave, the integrations. The dashboard assistant links its answers here, to a section.
 */
export function DocsPage() {
  const { name = 'spec' } = useParams()
  const { hash } = useLocation()
  const list = useLoad((a) => a.listDocs(), [])
  const doc = useLoad((a) => a.getDoc(name), [name])
  // Scroll to the section once the document is there.
  useEffect(() => {
    if (!doc.data || !hash) return
    document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ block: 'start' })
  }, [doc.data, hash])
  return (
    <Page title="Docs" icon={<BookText />} className="flex flex-col md:flex-row">
      <nav
        className="flex shrink-0 flex-wrap gap-0.5 border-b p-2 md:block md:w-52 md:overflow-y-auto md:border-r md:border-b-0"
        aria-label="Documents"
      >
        {(list.data ?? []).map((d) => (
          <NavLink
            key={d.name}
            to={`/docs/${d.name}`}
            className={cn(
              'flex h-7 items-center rounded-md px-2 text-fg-secondary hover:bg-secondary',
              d.name === name && 'bg-secondary text-foreground',
            )}
          >
            <span className="truncate">{d.title}</span>
          </NavLink>
        ))}
      </nav>
      <div className="min-w-0 flex-1 overflow-auto px-4 py-6 md:px-8" data-testid="doc">
        <div className="mx-auto max-w-[720px]">
          {doc.error ? (
            doc.error.message.includes('not found') || doc.error.message.includes('no such') ? (
              <EmptyState text="No such document." />
            ) : (
              <ErrorState error={doc.error} retry={doc.reload} />
            )
          ) : !doc.data ? (
            <LoadingRows />
          ) : (
            <DocBody text={doc.data.text} />
          )}
        </div>
      </div>
    </Page>
  )
}
