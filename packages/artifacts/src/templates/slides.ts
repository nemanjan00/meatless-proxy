import { Marp } from '@marp-team/marp-core'
import { ValidationError } from '@mp/core'
import { renderMarkdown } from './markdown.ts'
import { shell } from './page.ts'
import { escapeHtml } from './text.ts'
import type { PreparedTemplate, RenderContext, TemplateInput } from './types.ts'

/**
 * The `slides` type: a deck from Markdown. Slides are separated by a line `---` (not inside a code block); a line
 * starting `Note:` begins the slide's presenter notes. An optional front matter (`---`, `aspect: 4:3`, `---`) sets the
 * aspect (16:9 by default); `marp: true` there renders the deck with Marp (its directives: `theme`, `paginate`,
 * `class`, `header`, `footer`, `<!-- _class: lead -->`…, in the kit's own `vegan` theme by default). The page shows
 * it with reveal.js (kit.js), or the kit's own deck when that doesn't load.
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

/** The front matter of a deck, when it starts with one: `{ aspect, marp }`, its lines, and the rest of the Markdown. */
export function deckFrontMatter(md: string): { aspect?: Aspect; marp?: boolean; lines?: string[]; body: string } {
  const m = /^﻿?---[ \t]*\r?\n((?:[ \t]*[\w-]+[ \t]*:[^\n]*\r?\n)+)---[ \t]*(?:\r?\n|$)/.exec(md)
  if (!m) return { body: md }
  const lines = m[1]!.split(/\r?\n/).filter((l) => l.trim())
  const out: { aspect?: Aspect; marp?: boolean; lines?: string[]; body: string } = { body: md.slice(m[0].length), lines }
  for (const line of lines) {
    const kv = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line)
    if (kv?.[1] === 'aspect' && (kv[2] === '16:9' || kv[2] === '4:3')) out.aspect = kv[2]
    if (kv?.[1] === 'size' && (kv[2] === '16:9' || kv[2] === '4:3')) out.aspect ??= kv[2]
    if (kv?.[1] === 'marp' && kv[2] === 'true') out.marp = true
  }
  return out
}

/** The kit's Marp theme: the deck in the house style, from the kit's tokens (light and dark follow the page). */
export const MARP_THEME = `/* @theme vegan */
/* @size 16:9 1280px 720px */
/* @size 4:3 960px 720px */
section{width:1280px;height:720px;box-sizing:border-box;padding:72px 88px;display:flex;flex-direction:column;justify-content:flex-start;gap:0;background:var(--bg,#fff);color:var(--fg,#282a30);font-family:var(--font,system-ui,sans-serif);font-size:30px;line-height:1.45;letter-spacing:-.005em}
section.lead,section.title{justify-content:center}
h1{font-size:60px;line-height:1.1;letter-spacing:-.025em;font-weight:600;margin:0 0 24px}
h2{font-size:44px;line-height:1.15;letter-spacing:-.02em;font-weight:600;margin:0 0 24px}
h3{font-size:34px;font-weight:600;margin:0 0 16px}
p,ul,ol{margin:0 0 18px}li{margin:6px 0}
a{color:var(--link,#5e6ad2);text-decoration:none}
strong{font-weight:600}em{color:var(--fg-2,#3c4149)}
code{font-family:var(--mono,monospace);font-size:.85em;background:var(--code-bg,#f6f5f7);border-radius:6px;padding:.1em .35em}
pre{background:var(--code-bg,#f6f5f7);border:1px solid var(--border,#e9e8ea);border-radius:12px;padding:20px 24px;font-size:22px;line-height:1.5;overflow:hidden}
pre code{background:none;padding:0}
blockquote{margin:0 0 18px;padding-left:20px;border-left:3px solid var(--brand,#5e6ad2);color:var(--fg-2,#3c4149)}
table{border-collapse:collapse;font-size:24px}th,td{border-bottom:1px solid var(--border,#e9e8ea);padding:8px 14px;text-align:left}th{color:var(--fg-3,#6f6e77);font-weight:500}
img{max-width:100%;max-height:100%}
header,footer{position:absolute;left:88px;right:88px;font-size:18px;color:var(--fg-3,#6f6e77)}header{top:28px}footer{bottom:28px}
section::after{position:absolute;right:40px;bottom:28px;font-size:18px;color:var(--fg-4,#86848d)}
section.invert{background:var(--fg,#282a30);color:var(--bg,#fff)}`

let marp: Marp | null = null
const marpOf = () => {
  if (marp) return marp
  marp = new Marp({ html: false, inlineSVG: false, script: false, math: false, emoji: { shortcode: true, unicode: false } })
  marp.themeSet.add(MARP_THEME)
  marp.themeSet.default = marp.themeSet.get('vegan')!
  return marp
}

/** A Marp deck: its sections (in `div.marpit`), its CSS, and each slide's notes (`Note:` and Marp's comments). */
export function renderMarpDeck(md: string): { html: string; css: string; notes: string[]; aspect: Aspect } {
  const fm = deckFrontMatter(md)
  const slides = parseSlides(md)
  const aspect = fm.aspect ?? '16:9'
  const front = [
    ...(fm.lines ?? []).filter((l) => !/^\s*aspect\s*:/.test(l)),
    ...(fm.aspect && !(fm.lines ?? []).some((l) => /^\s*size\s*:/.test(l)) ? [`size: ${fm.aspect}`] : []),
  ]
  const source = `---\n${front.join('\n')}\n---\n\n${slides.map((s) => s.markdown).join('\n\n---\n\n')}\n`
  const r = marpOf().render(source)
  const notes = slides.map((s, i) => [s.notes, ...(r.comments[i] ?? [])].filter(Boolean).join('\n\n'))
  return { html: r.html, css: r.css, notes, aspect }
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
  if (deckFrontMatter(md).marp) {
    const deck = renderMarpDeck(md)
    return shell({
      title: ctx.title,
      kitBase: ctx.kitBase,
      kind: 'slides',
      body: `<style>${deck.css}</style>\n<main class="kit-deck kit-marp" aria-roledescription="slide deck" aria-label="${escapeHtml(ctx.title)}">\n${deck.html}\n</main>`,
      data: { aspect: deck.aspect, notes: deck.notes, marp: true },
      capabilities: ctx.capabilities,
      bodyClass: `kit-deck-body${deck.aspect === '4:3' ? ' kit-ar-43' : ''}`,
      description: ctx.description,
    })
  }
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
