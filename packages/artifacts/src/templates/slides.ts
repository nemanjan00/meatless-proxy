import { ValidationError } from '@mp/core'
import { renderMarkdown } from './markdown.ts'
import { shell } from './page.ts'
import { escapeHtml } from './text.ts'
import type { PreparedTemplate, RenderContext, TemplateInput } from './types.ts'

/**
 * The `slides` type: a deck from Markdown. Slides are separated by a line `---` (not inside a code block); a line
 * starting `Note:` begins the slide's presenter notes. An optional front matter (`---`, `aspect: 4:3`, `---`) sets the
 * aspect (16:9 by default).
 */

export const SLIDES_MAX = 300
export type Aspect = '16:9' | '4:3'

export interface Slide {
  /** The slide's Markdown, without its notes. */
  markdown: string
  /** Presenter notes (plain text), or ''. */
  notes: string
  /** The slide rendered (escaped Markdown). */
  html: string
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/

/** The front matter of a deck, when it starts with one: `{ aspect }` and the rest of the Markdown. */
export function deckFrontMatter(md: string): { aspect?: Aspect; body: string } {
  const m = /^﻿?---[ \t]*\r?\n((?:[ \t]*[\w-]+[ \t]*:[^\n]*\r?\n)+)---[ \t]*(?:\r?\n|$)/.exec(md)
  if (!m) return { body: md }
  const out: { aspect?: Aspect; body: string } = { body: md.slice(m[0].length) }
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line)
    if (kv?.[1] === 'aspect' && (kv[2] === '16:9' || kv[2] === '4:3')) out.aspect = kv[2]
  }
  return out
}

/** A deck's slides: split on `---` lines outside code fences; `Note:` starts the notes. Empty slides are dropped. */
export function parseSlides(md: string): Slide[] {
  const { body } = deckFrontMatter(md)
  const chunks: string[][] = [[]]
  let fence: string | null = null
  for (const line of body.split(/\r?\n/)) {
    const f = FENCE.exec(line)
    if (f) {
      if (!fence) fence = f[1]![0]!
      else if (f[1]![0] === fence) fence = null
    }
    if (!fence && /^\s{0,3}---\s*$/.test(line)) {
      chunks.push([])
      continue
    }
    chunks[chunks.length - 1]!.push(line)
  }
  return chunks
    .map((lines) => {
      const at = lines.findIndex((l) => /^\s{0,3}notes?:/i.test(l))
      const main = (at < 0 ? lines : lines.slice(0, at)).join('\n').trim()
      const notes =
        at < 0
          ? ''
          : lines
              .slice(at)
              .join('\n')
              .replace(/^\s{0,3}notes?:\s*/i, '')
              .trim()
      return { markdown: main, notes, html: main ? renderMarkdown(main, { anchors: false }).html : '' }
    })
    .filter((s) => s.markdown || s.notes)
}

/** Whether a slide is a title slide: a heading and at most a short line or two under it. */
export const isTitleSlide = (s: Slide) => {
  const lines = s.markdown.split('\n').filter((l) => l.trim())
  return (
    lines.length >= 1 &&
    lines.length <= 3 &&
    /^#{1,2}\s/.test(lines[0]!) &&
    lines.slice(1).every((l) => !/^\s*([-*+]|\d+\.|#|\||```)/.test(l))
  )
}

export function prepareSlides(input: TemplateInput): PreparedTemplate {
  const md = input.content
  if (typeof md !== 'string' || !md.trim())
    throw new ValidationError('slides need content: Markdown, the slides separated by lines of ---')
  const slides = parseSlides(md)
  if (!slides.length) throw new ValidationError('the deck has no slides')
  if (slides.length > SLIDES_MAX) throw new ValidationError(`a deck has at most ${SLIDES_MAX} slides`)
  const aspect = input.options?.aspect
  if (aspect !== undefined && aspect !== '16:9' && aspect !== '4:3') throw new ValidationError('aspect is 16:9 or 4:3')
  const { aspect: own, body } = deckFrontMatter(md)
  const text = aspect && aspect !== own ? `---\naspect: ${aspect}\n---\n${body}` : md
  return { kind: 'slides', entry: 'slides.md', files: [{ path: 'slides.md', bytes: new TextEncoder().encode(text) }] }
}

/** The deck: every slide on the page (kit.js shows one at a time, scales it, and prints one per page). */
export function renderSlides(md: string, ctx: RenderContext): string {
  const slides = parseSlides(md)
  const aspect = deckFrontMatter(md).aspect ?? '16:9'
  const sections = slides
    .map((s, i) => {
      const title = isTitleSlide(s)
      return `<section class="kit-slide${title ? ' kit-title' : ''}${i === 0 ? ' kit-current' : ''}" aria-label="Slide ${i + 1} of ${slides.length}"${i === 0 ? '' : ' aria-hidden="true"'}>${s.html}<span class="kit-slide-no">${i + 1}</span></section>`
    })
    .join('\n')
  const body = `<main class="kit-deck" aria-roledescription="slide deck" aria-label="${escapeHtml(ctx.title)}">
${sections || `<section class="kit-slide kit-title kit-current"><h1>${escapeHtml(ctx.title)}</h1></section>`}
</main>`
  return shell({
    title: ctx.title,
    kitBase: ctx.kitBase,
    kind: 'slides',
    body,
    data: { aspect, notes: slides.map((s) => s.notes) },
    capabilities: ctx.capabilities,
    bodyClass: `kit-deck-body${aspect === '4:3' ? ' kit-ar-43' : ''}`,
    description: ctx.description,
  })
}
