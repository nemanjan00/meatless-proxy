import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type DocContent, type DocInfo, docAnchor } from '@mp/api'

/**
 * The documentation shipped with the server, for the dashboard assistant (`assistant.docs_search`,
 * `assistant.docs_read`) and the web UI's Docs page (`GET /api/docs`): `docs/*.md` (the spec, the
 * setup guide, how employees behave, …), `CONTEXT.md`, the README and the integrations' READMEs.
 * Read from disk once, at first use: the image ships `docs/` next to `packages/` (see the Dockerfile).
 */

/** The repository root, from this file (packages/server/src/assistant). */
export const DEFAULT_DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

/** docs/*.md files that are for contributors only, not for people using the app. */
const SKIP = new Set(['benchmark.md'])

/** A heading and the text under it, up to the next heading. */
export interface DocSection {
  doc: string
  heading: string
  level: number
  anchor: string
  /** The line the heading is on (0-based). */
  line: number
  text: string
}

export interface DocHit {
  doc: string
  title: string
  heading: string
  /** The Docs page link: `/docs/spec#harness-chat`. */
  link: string
  snippet: string
}

interface Doc extends DocContent {
  sections: DocSection[]
}

/** The most characters `read` returns at once. */
export const DOC_READ_MAX = 12_000

const STOP = new Set(
  'a an and are as at be by can do does for from how i in is it its me my of on or the this to what when where which who why with you your'.split(
    ' ',
  ),
)

const terms = (q: string) =>
  [
    ...new Set(
      q
        .toLowerCase()
        .split(/[^\p{L}\p{N}_.-]+/u)
        .filter((t) => t.length > 1 && !STOP.has(t)),
    ),
  ]

const count = (hay: string, needle: string) => {
  let n = 0
  for (let i = hay.indexOf(needle); i !== -1 && n < 50; i = hay.indexOf(needle, i + needle.length)) n++
  return n
}

/** Splits markdown into sections by heading (`#` to `####`), ignoring fenced code. */
export function sectionsOf(doc: string, markdown: string): DocSection[] {
  const lines = markdown.split('\n')
  const out: DocSection[] = []
  let fence = false
  let cur: DocSection | null = null
  const body: string[] = []
  const seen = new Map<string, number>()
  const close = () => {
    if (cur) out.push({ ...cur, text: body.join('\n').trim() })
    body.length = 0
  }
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const m = fence ? null : /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!m) {
      body.push(line)
      return
    }
    close()
    const heading = m[2]!
    let anchor = docAnchor(heading)
    // Repeated headings get -1, -2, … as on GitHub (and the Docs page).
    const n = seen.get(anchor) ?? 0
    seen.set(anchor, n + 1)
    if (n) anchor = `${anchor}-${n}`
    cur = { doc, heading, level: m[1]!.length, anchor, line: i, text: '' }
  })
  close()
  return out
}

export class DocsIndex {
  private docs: Map<string, Doc> | null = null

  /** @param root the repository root: `docs/`, `CONTEXT.md`, `README.md` and `packages/integration-*` are read from it */
  constructor(private root: string = DEFAULT_DOCS_ROOT) {}

  private load(): Map<string, Doc> {
    if (this.docs) return this.docs
    const docs = new Map<string, Doc>()
    const add = (name: string, path: string) => {
      try {
        const text = readFileSync(path, 'utf8')
        const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? name
        docs.set(name, { name, title, text, sections: sectionsOf(name, text) })
      } catch {}
    }
    const dir = join(this.root, 'docs')
    if (existsSync(dir))
      for (const f of readdirSync(dir).sort())
        if (f.endsWith('.md') && !SKIP.has(f)) add(basename(f, '.md').toLowerCase(), join(dir, f))
    add('context', join(this.root, 'CONTEXT.md'))
    add('readme', join(this.root, 'README.md'))
    const packages = join(this.root, 'packages')
    if (existsSync(packages))
      for (const p of readdirSync(packages).sort())
        if (p.startsWith('integration-')) add(p, join(packages, p, 'README.md'))
    this.docs = docs
    return docs
  }

  list(): DocInfo[] {
    return [...this.load().values()].map((d) => ({ name: d.name, title: d.title }))
  }

  get(name: string): DocContent | null {
    const d = this.load().get(name)
    return d ? { name: d.name, title: d.title, text: d.text } : null
  }

  /** The sections best matching `query`: headings count most, then how often its words appear. */
  search(query: string, limit = 6): DocHit[] {
    const words = terms(query)
    if (!words.length) return []
    const phrase = query.trim().toLowerCase()
    const scored: { s: DocSection; score: number }[] = []
    for (const d of this.load().values())
      for (const s of d.sections) {
        const head = s.heading.toLowerCase()
        const text = s.text.toLowerCase()
        let score = 0
        let matched = 0
        for (const w of words) {
          const h = count(head, w)
          const t = count(text, w)
          if (h || t) matched++
          score += h * 6 + Math.min(t, 10)
        }
        if (!matched) continue
        score *= matched / words.length
        if (phrase.length > 3 && (head.includes(phrase) || text.includes(phrase))) score += 8
        scored.push({ s, score })
      }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, Math.max(1, Math.min(limit, 20))).map(({ s }) => ({
      doc: s.doc,
      title: this.load().get(s.doc)!.title,
      heading: s.heading,
      link: `/docs/${s.doc}#${s.anchor}`,
      snippet: snippetOf(s.text, words),
    }))
  }

  /**
   * A document, or one section of it with its subsections (`anchor`), at most `DOC_READ_MAX` characters
   * from `offset`. Null for an unknown document or section.
   */
  read(
    name: string,
    opts: { anchor?: string; offset?: number } = {},
  ): { doc: string; title: string; link: string; text: string; offset: number; total: number; more: boolean } | null {
    const d = this.load().get(name)
    if (!d) return null
    let text = d.text
    let link = `/docs/${d.name}`
    if (opts.anchor) {
      const i = d.sections.findIndex((s) => s.anchor === opts.anchor)
      if (i < 0) return null
      const start = d.sections[i]!
      const end = d.sections.findIndex((s, j) => j > i && s.level <= start.level)
      const lines = d.text.split('\n')
      text = lines.slice(start.line, end < 0 ? lines.length : d.sections[end]!.line).join('\n')
      link = `${link}#${start.anchor}`
    }
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const part = text.slice(offset, offset + DOC_READ_MAX)
    return {
      doc: d.name,
      title: d.title,
      link,
      text: part,
      offset,
      total: text.length,
      more: offset + part.length < text.length,
    }
  }
}

function snippetOf(text: string, words: string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  const at = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), flat.length)
  const start = Math.max(0, at - 80)
  const out = flat.slice(start, start + 280)
  return `${start > 0 ? '…' : ''}${out}${start + 280 < flat.length ? '…' : ''}`
}
