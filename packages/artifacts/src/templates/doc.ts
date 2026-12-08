import { ValidationError } from '@mp/core'
import { dropTitleHeading, renderMarkdown } from './markdown.ts'
import { byline, header, shell } from './page.ts'
import type { PreparedTemplate, RenderContext, TemplateInput } from './types.ts'

/** Headings (h2, h3) a document needs before it gets a table of contents. */
export const TOC_MIN_HEADINGS = 3
/** Characters of a document's Markdown. */
export const DOC_MAX_CHARS = 2_000_000

export function prepareDoc(input: TemplateInput): PreparedTemplate {
  const md = input.content
  if (typeof md !== 'string' || !md.trim()) throw new ValidationError('a doc needs content: its Markdown, as text')
  if (md.length > DOC_MAX_CHARS) throw new ValidationError(`a doc is at most ${DOC_MAX_CHARS} characters of Markdown`)
  return { kind: 'doc', entry: 'index.md', files: [{ path: 'index.md', bytes: new TextEncoder().encode(md) }] }
}

/** A long-form document: title, byline, lede, a table of contents for longer ones, the text. */
export function renderDoc(markdown: string, ctx: RenderContext): string {
  const { html, headings } = renderMarkdown(dropTitleHeading(markdown, ctx.title))
  const toc =
    headings.length >= TOC_MIN_HEADINGS
      ? `<aside class="kit-toc" aria-label="Contents"><details><summary>Contents</summary><nav>${headings
          .map((h) => `<a href="#${h.id}"${h.level === 3 ? ' class="kit-l3"' : ''}>${h.html.replace(/<[^>]*>/g, '')}</a>`)
          .join('')}</nav></details></aside>`
      : ''
  const words = markdown.split(/\s+/).filter(Boolean).length
  const minutes = Math.max(1, Math.round(words / 230))
  const body = `<main class="kit-page${toc ? '' : ' kit-narrow'}">
${header({
  title: ctx.title,
  lede: ctx.description,
  byline: byline({
    author: ctx.author,
    date: ctx.date,
    version: ctx.version,
    extra: words > 300 ? [`<span>${minutes} min read</span>`] : [],
  }),
})}
<div class="kit-doc${toc ? ' kit-has-toc' : ''}"><article class="kit-prose">${html}</article>${toc}</div>
</main>`
  return shell({
    title: ctx.title,
    kitBase: ctx.kitBase,
    kind: 'doc',
    body,
    capabilities: ctx.capabilities,
    description: ctx.description,
  })
}
