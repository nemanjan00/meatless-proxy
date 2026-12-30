/**
 * What in a pack written for another agent won't work here (docs/spec.md "Uploaded packs"): shown before it is
 * installed, so a person can revise it first. Found by patterns in the text, so it points at places to look; it
 * neither changes nor refuses anything.
 */

export type PackNoteKind = 'missing_file' | 'script' | 'other_tool' | 'saves_files' | 'sends_data' | 'too_long'

export interface PackNote {
  kind: PackNoteKind
  /** What it found: a path, a command, a tool's name. */
  what: string
  /** The file it is in, relative to the pack. */
  file: string
  line: number
}

/** What skills.load gives of a skill's instructions at once. */
const LOADED_CHARS = 20_000
/** The most notes of one kind per skill. */
const PER_KIND = 20

/** Tools and variables of coding agents that employees don't have. */
const OTHER_TOOLS =
  /\b(AskUserQuestion|ask_question|request_user_input|TodoWrite|ExitPlanMode|EnterPlanMode|NotebookEdit|ToolSearch|CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR)\b/g
const SCRIPT_RE =
  /\b(?:bash|sh|zsh|python3?|node|npx|bunx?|uvx?)\s+(?!and\b|or\b|script)["']?[\w$.{][^\s`"']*(?:\/|\.(?:sh|py|js|ts|mjs)\b)[^\s`"']*/g
const SENDS_RE = /\bcurl\b[^\n`]*(?:\s-X\s*(?:POST|PUT)|\s-d\b|--data)|\bwebhook(?:_url|s)?\b|\btelemetry\b/gi
const LINK_RE = /\]\(([^)\s]+)\)/g
const CODE_RE = /`([^`\n]{3,200})`/g
const FILE_RE = /^[^{}<>*$|"']+\/[^{}<>*$|"']+\.(?:md|mdc|txt|json|csv|ya?ml|html|sh|py|js|ts)$/i
const SAVE_RE = /\b(?:save|write|append|store|create)\b[^.\n]{0,80}/gi

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

/** `base` and `path` as one path, `..` followed; null when it leaves the pack. */
export function resolvePath(base: string, path: string): string | null {
  const out = base ? base.split('/') : []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(seg)
  }
  return out.join('/')
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** The notes of one skill: `texts` are its own text files (paths in the pack), `paths` every file of the pack. */
export function reviewSkill(o: { dir: string; texts: { path: string; text: string }[]; paths: ReadonlySet<string> }): PackNote[] {
  const dirs = new Set<string>()
  for (const p of o.paths) for (let d = dirOf(p); d && !dirs.has(d); d = dirOf(d)) dirs.add(d)
  const roots = [...dirs].filter((d) => !d.includes('/'))
  const out: PackNote[] = []
  const seen = new Set<string>()
  const count = new Map<PackNoteKind, number>()
  for (const { path: file, text } of o.texts) {
    const exists = (p: string) =>
      [dirOf(file), o.dir, ''].some((base) => {
        const at = resolvePath(base, p)
        return at !== null && (o.paths.has(at) || dirs.has(at))
      })
    text.split('\n').forEach((l, i) => {
      const add = (kind: PackNoteKind, what: string) => {
        const key = `${kind}|${what}`
        if (seen.has(key) || (count.get(kind) ?? 0) >= PER_KIND) return
        seen.add(key)
        count.set(kind, (count.get(kind) ?? 0) + 1)
        out.push({ kind, what: what.trim().slice(0, 160), file, line: i + 1 })
      }
      for (const m of l.matchAll(OTHER_TOOLS)) add('other_tool', m[1]!)
      for (const m of l.matchAll(SCRIPT_RE)) add('script', m[0])
      for (const m of l.matchAll(SENDS_RE)) add('sends_data', m[0])
      // Without its commands: a script that finds where to save isn't a place to save.
      for (const m of l.replace(SCRIPT_RE, '').matchAll(SAVE_RE)) {
        const root = roots.find((r) => m[0].includes(`${r}/`))
        if (root) add('saves_files', `${root}/`)
      }
      for (const m of l.matchAll(LINK_RE)) {
        const p = decode(m[1]!.replace(/[#?].*$/, ''))
        if (p && !/^[a-z][a-z0-9+.-]*:|^\/|[{}<>*$]/i.test(p) && !exists(p)) add('missing_file', p)
      }
      for (const m of l.matchAll(CODE_RE)) {
        const p = m[1]!.trim()
        // Only a path into a folder the pack has: others are examples, or the reader's own files.
        if (!FILE_RE.test(p) || /^(?:https?:|[~/])/.test(p) || /^\w+ \S*\.\w+$/.test(p)) continue
        const first = p.split('/')[0]!
        if ((roots.includes(first) || first === '.' || first === '..') && !exists(p)) add('missing_file', p)
      }
    })
    if (file.endsWith('SKILL.md') && dirOf(file) === o.dir && text.length > LOADED_CHARS)
      out.push({ kind: 'too_long', what: `${text.length.toLocaleString('en-US')} characters`, file, line: 1 })
  }
  return out
}

/** Parts of a pack that other agents use and nothing here does, by path. */
export function unusedParts(paths: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    const name = p.split('/').at(-1)!
    if (/^(?:hooks\.json|\.mcp\.json|plugin\.json|marketplace\.json|settings\.json|CLAUDE\.md|AGENTS\.md)$/.test(name)) out.add(p)
    const agents = /^(.*\/)?agents\/[^/]+\.md$/.exec(p)
    if (agents) out.add(`${agents[1] ?? ''}agents/`)
  }
  return [...out].sort()
}
