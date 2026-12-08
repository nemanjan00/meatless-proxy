import { isValidElement, type ReactNode } from 'react'
import Md from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { HighlightedBlock } from '@/components/code-view.tsx'
import { ChatLink } from '@/components/links.tsx'
import { linkifyDoc, markTags } from '@/lib/doclinks.ts'
import { cn } from '@/lib/utils.ts'

/** Image data URLs a resolver may hand back (the mock's file URLs): raster types only, never SVG. */
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,/

/**
 * Renders a markdown document: `[[kind:id|label]]` links become in-app links,
 * and chat tags (`@employee#session-slug`) are highlighted. `resolveUrl` maps
 * relative links and images (a README's `docs/guide.md`, a file's `./chart.png`)
 * to where they live; one it returns null for is shown as plain text.
 */
export function Markdown({
  text,
  className,
  resolve,
  resolveUrl,
  tags = false,
  highlightCode = false,
}: {
  text: string
  className?: string
  resolve?: (kind: string, id: string) => string | undefined
  resolveUrl?: (url: string, kind: 'link' | 'image') => string | null
  tags?: boolean
  /** Highlight fenced code blocks that name their language (loads Shiki). */
  highlightCode?: boolean
}) {
  let src = linkifyDoc(text, resolve)
  if (tags) src = markTags(src)
  return (
    <div className={cn('prose-doc', className)}>
      <Md
        remarkPlugins={[remarkGfm]}
        urlTransform={(url, key) => {
          if (url.startsWith('tag:')) return url
          const kind = key === 'src' ? 'image' : 'link'
          const u = resolveUrl ? resolveUrl(url, kind) : url
          if (!u) return ''
          if (u.startsWith('/') || /^https?:/.test(u)) return u
          return kind === 'image' && DATA_IMAGE.test(u) ? u : ''
        }}
        components={{
          a: ({ href = '', children }) => {
            if (href.startsWith('tag:'))
              return <span className="rounded-sm bg-accent-tint px-0.5 font-medium text-[#828fff]">{children}</span>
            if (!href) return <span>{children}</span>
            return <ChatLink href={href}>{children}</ChatLink>
          },
          ...(highlightCode
            ? {
                pre: ({ children }: { children?: ReactNode }) => {
                  const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children.props : null
                  const lang = /language-([\w+-]+)/.exec(code?.className ?? '')?.[1]
                  if (!code || !lang || typeof code.children !== 'string') return <pre>{children}</pre>
                  return <HighlightedBlock text={code.children.replace(/\n$/, '')} lang={lang} />
                },
              }
            : {}),
          img: ({ src, alt }) =>
            typeof src === 'string' && src ? (
              <img src={src} alt={alt ?? ''} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
            ) : alt ? (
              <span className="text-fg-tertiary">[{alt}]</span>
            ) : null,
        }}
      >
        {src}
      </Md>
    </div>
  )
}
