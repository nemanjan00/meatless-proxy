import type { FileContent } from '@mp/api'

/**
 * Employees' files on the Files page: links (`/files/<employee>/<path>`, a directory with a trailing slash),
 * which preview a file gets, its language for highlighting, and parsing CSV and TSV.
 */

const enc = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/')

/** The Files page link of a file, or of a directory (`dir`: ends with `/`). The root is `/files/<employee>/`. */
export function filesHref(employeeId: string, path: string, dir = false): string {
  const p = enc(path)
  return `/files/${encodeURIComponent(employeeId)}/${p}${dir && p ? '/' : ''}`
}

/** The absolute link to copy (the page's origin). */
export const absoluteHref = (href: string) => `${window.location.origin}${href}`

/** What a Files page URL's rest (`*` after the employee) names: a path, and whether it is a directory. */
export function parseFilesSplat(splat: string | undefined): { path: string; dir: boolean } {
  const raw = splat ?? ''
  const parts = raw
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })
  const path = `/${parts.join('/')}`
  return { path, dir: path === '/' || raw.endsWith('/') }
}

/** Every directory above a path, from `/`: `/a/b/c.txt` → `['/', '/a', '/a/b']`. */
export function ancestors(path: string): string[] {
  const parts = path.split('/').filter(Boolean)
  return ['/', ...parts.slice(0, -1).map((_, i) => `/${parts.slice(0, i + 1).join('/')}`)]
}

/** A path's breadcrumbs: each directory, then the file or directory itself. */
export function breadcrumbs(path: string): { name: string; path: string }[] {
  const parts = path.split('/').filter(Boolean)
  return parts.map((name, i) => ({ name, path: `/${parts.slice(0, i + 1).join('/')}` }))
}

/** A path's last part. */
export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** A file name's extension, lowercase, without the dot ('' for none, or a dotfile like `.env`). */
export function extOf(name: string): string {
  const base = baseName(name)
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}

/** Resolves a relative link (`../a.md`, `./b.png`) against a directory, to an absolute path. */
export function resolvePath(dir: string, rel: string): string {
  const out = rel.startsWith('/') ? [] : dir.split('/').filter(Boolean)
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return `/${out.join('/')}`
}

/** A link that points within the same files (no scheme, not `//host`, not an in-page `#anchor`). */
export const isRelativeLink = (url: string) =>
  !!url && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//') && !url.startsWith('#')

// ─── previews ───────────────────────────────────────────────────────────────

/** How a file is shown. */
export type PreviewKind = 'image' | 'video' | 'pdf' | 'svg' | 'markdown' | 'csv' | 'tsv' | 'json' | 'code' | 'binary'

/** Types shown inline (by the bytes, as the server sniffs them). SVG is not one: it is a document that can carry scripts. */
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
/** Videos played inline (by the bytes): an env.capture's demo.webm, an MP4. */
export const VIDEO_MIMES = ['video/webm', 'video/mp4']

/** The preview for a file: by its bytes first (images, PDF, binary), then by its name. */
export function previewKind(f: Pick<FileContent, 'path' | 'encoding' | 'mime' | 'content'>): PreviewKind {
  const ext = extOf(f.path)
  if (f.encoding === 'base64') {
    if (f.mime && IMAGE_MIMES.includes(f.mime)) return 'image'
    if (f.mime && VIDEO_MIMES.includes(f.mime)) return 'video'
    if (f.mime === 'application/pdf' || (!f.mime && ext === 'pdf' && f.content.startsWith('JVBER'))) return 'pdf'
    return 'binary'
  }
  if (f.mime === 'image/svg+xml' || ext === 'svg') return 'svg'
  if (['md', 'markdown', 'mdx'].includes(ext)) return 'markdown'
  if (ext === 'csv') return 'csv'
  if (ext === 'tsv' || ext === 'tab') return 'tsv'
  if (['json', 'geojson', 'jsonc', 'webmanifest'].includes(ext) || f.mime === 'application/json') return 'json'
  return 'code'
}

/** Extensions (and whole names) that aren't their own Shiki language id. */
const LANG_BY_EXT: Record<string, string> = {
  mjs: 'javascript',
  cjs: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  h: 'c',
  hpp: 'cpp',
  cc: 'cpp',
  hh: 'cpp',
  kt: 'kotlin',
  kts: 'kotlin',
  rs: 'rust',
  rb: 'ruby',
  py: 'python',
  pyi: 'python',
  ps1: 'powershell',
  yml: 'yaml',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  env: 'dotenv',
  tf: 'terraform',
  htm: 'html',
  svg: 'xml',
  xsd: 'xml',
  plist: 'xml',
  csv: 'csv',
  tsv: 'tsv',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  gql: 'graphql',
  md: 'markdown',
  mdx: 'mdx',
  jsonc: 'jsonc',
  geojson: 'json',
  webmanifest: 'json',
  ipynb: 'json',
  diff: 'diff',
  patch: 'diff',
  log: 'log',
  txt: 'text',
  text: 'text',
}
const LANG_BY_NAME: Record<string, string> = {
  dockerfile: 'docker',
  makefile: 'make',
  '.env': 'dotenv',
  '.gitignore': 'text',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby',
  rakefile: 'ruby',
  justfile: 'just',
}

/** The highlighting language of a file (a Shiki id), or `text` for plain text. */
export function languageOf(path: string, firstLine = ''): string {
  const name = baseName(path).toLowerCase()
  if (LANG_BY_NAME[name]) return LANG_BY_NAME[name]
  if (name.startsWith('.env')) return 'dotenv'
  if (name.startsWith('dockerfile')) return 'docker'
  const ext = extOf(path)
  if (ext) return LANG_BY_EXT[ext] ?? ext
  const bang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(firstLine)
  const first = bang?.[1]?.split('/').pop()
  const prog = first === 'env' ? bang?.[2] : first
  if (prog && /^(ba|z|da|k)?sh$/.test(prog)) return 'shellscript'
  if (prog?.startsWith('python')) return 'python'
  if (prog === 'node') return 'javascript'
  return 'text'
}

const LANG_NAMES: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript JSX',
  typescript: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript JSX',
  javascript: 'JavaScript',
  python: 'Python',
  shellscript: 'Shell script',
  go: 'Go',
  rust: 'Rust',
  ruby: 'Ruby',
  java: 'Java',
  kotlin: 'Kotlin',
  c: 'C',
  cpp: 'C++',
  cs: 'C#',
  php: 'PHP',
  sql: 'SQL',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  xml: 'XML',
  yaml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  dotenv: 'Env file',
  docker: 'Dockerfile',
  make: 'Makefile',
  graphql: 'GraphQL',
  terraform: 'Terraform',
  diff: 'Diff',
  log: 'Log',
  vue: 'Vue',
  svelte: 'Svelte',
  swift: 'Swift',
  lua: 'Lua',
}

/** A highlighting language as people say it: `ts` → TypeScript. */
export const languageName = (lang: string) => LANG_NAMES[lang] ?? lang.charAt(0).toUpperCase() + lang.slice(1)

// ─── large files ────────────────────────────────────────────────────────────

/** How much of a text file is shown at first (and added by each "load more"). */
export const PREVIEW_CHUNK_BYTES = 256 * 1024

/** The first `limit` characters of a text, cut at a line end when there is one near. */
export function firstPart(text: string, limit: number): { shown: string; more: boolean } {
  if (text.length <= limit) return { shown: text, more: false }
  const cut = text.lastIndexOf('\n', limit)
  return { shown: text.slice(0, cut > limit * 0.8 ? cut + 1 : limit), more: true }
}

// ─── CSV and TSV ────────────────────────────────────────────────────────────

/** Rows of a CSV (RFC 4180: quoted fields, `""` escapes, newlines in quotes) or TSV text. */
export function parseDelimited(text: string, sep: ',' | '\t'): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = 0
  const src = text.replace(/^﻿/, '')
  while (i < src.length) {
    const c = src[i]!
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
      } else field += c
      i++
      continue
    }
    if (c === '"' && field === '') quoted = true
    else if (c === sep) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
    i++
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

const NUMERIC = /^\s*[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?\s*%?\s*$/

/** Compares two cells: as numbers when both are, else as text (natural order); empty cells last. */
export function compareCells(a: string, b: string): number {
  if (a === '' || b === '') return a === b ? 0 : a === '' ? 1 : -1
  if (NUMERIC.test(a) && NUMERIC.test(b) && /\d/.test(a) && /\d/.test(b))
    return Number(a.replace(/[,%\s]/g, '')) - Number(b.replace(/[,%\s]/g, ''))
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

/** Rows sorted by a column (stable; `desc` reverses, keeping empty cells last). */
export function sortRows(rows: string[][], col: number, dir: 'asc' | 'desc'): string[][] {
  return rows
    .map((r, i) => [r, i] as const)
    .sort(([a, ia], [b, ib]) => {
      const x = a[col] ?? ''
      const y = b[col] ?? ''
      if (x === '' || y === '') return compareCells(x, y) || ia - ib
      const c = compareCells(x, y)
      return (dir === 'asc' ? c : -c) || ia - ib
    })
    .map(([r]) => r)
}
