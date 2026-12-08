import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The design kit (docs/spec.md#design-kit), served from the artifact origin under every version's path
 * (`<version path>/_kit/<file>`), so the CSP allows it and no CDN is needed: `kit.css` (tokens, type, layout, tables,
 * forms, slides, boards), `kit.js` (`window.kit`: theme, charts, the types' pages), `sdk.js` (`window.vegan`, the
 * runtime), `host.js` (an artifact's own link), the fonts, `LICENSES.txt`, and the libraries the types load on demand,
 * each only for its type: `echarts.js` (charts), `univer.js`/`univer.css` (sheets, a bundle), `xlsx.js` (SheetJS, .xlsx
 * downloads), `ag-grid.js` (big read-only tables), `reveal.js`/`reveal.css` (slides), `whiteboard.js`/`whiteboard.css`
 * (whiteboards: tldraw, a bundle) with tldraw's fonts, icons and translations under `tldraw/`, and the bundles' lazy
 * chunks under `chunks/`.
 */

/** The kit's version: in its files' headers and in `window.kit.version`. */
export const KIT_VERSION = '2'

/** The reserved directory of every version: an artifact's own files can't be published there. */
export const KIT_DIR = '_kit'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const KIT_SRC = join(here, '..', 'kit')
const KIT_DIST = join(KIT_SRC, 'dist')

const pkgDir = (entry: string) => dirname(require.resolve(entry))
/** A package's root directory (its own package.json's), whatever its exports and main say. */
const roots = new Map<string, string>()
const pkgRoot = (name: string) => {
  const hit = roots.get(name)
  if (hit) return hit
  for (const dir of require.resolve.paths(name) ?? []) {
    const d = join(dir, ...name.split('/'))
    if (existsSync(join(d, 'package.json'))) {
      roots.set(name, d)
      return d
    }
  }
  throw new Error(`${name} is not installed`)
}

interface Source {
  mime: string
  path: () => string | string[]
}

const CSS = 'text/css; charset=utf-8'
const JS = 'text/javascript; charset=utf-8'

/** The third-party files of the kit and their licences, for `LICENSES.txt` (docs and THIRD_PARTY/README.md too). */
const LICENSES: { head: string; file: () => string }[] = [
  {
    head: 'Inter (fonts: inter.woff2, inter-latin-ext.woff2), via @fontsource-variable/inter: SIL Open Font License 1.1',
    file: () => join(pkgDir('@fontsource-variable/inter/LICENSE'), 'LICENSE'),
  },
  {
    head: 'JetBrains Mono (font: mono.woff2), via @fontsource/jetbrains-mono: SIL Open Font License 1.1',
    file: () => join(pkgDir('@fontsource/jetbrains-mono/LICENSE'), 'LICENSE'),
  },
  { head: 'Apache ECharts (echarts.js): Apache License 2.0', file: () => join(dirname(pkgDir('echarts')), 'LICENSE') },
  {
    head: 'Univer (univer.js, univer.css, chunks/): Apache License 2.0',
    file: () => join(pkgRoot('@univerjs/presets'), 'LICENSE'),
  },
  { head: 'SheetJS Community Edition (xlsx.js): Apache License 2.0', file: () => join(pkgRoot('xlsx'), 'LICENSE') },
  { head: 'AG Grid Community (ag-grid.js): MIT License', file: () => join(pkgRoot('ag-grid-community'), 'LICENSE.txt') },
  { head: 'reveal.js (reveal.js, reveal.css): MIT License', file: () => join(pkgRoot('reveal.js'), 'LICENSE') },
  { head: 'tldraw (whiteboard.js, whiteboard.css): the tldraw license', file: () => join(pkgRoot('tldraw'), 'LICENSE.md') },
  {
    head: 'tldraw assets (tldraw/: fonts, icons, translations): the tldraw license',
    file: () => join(pkgRoot('@tldraw/assets'), 'LICENSE.md'),
  },
  { head: 'React and React DOM (in univer.js and whiteboard.js): MIT License', file: () => join(pkgRoot('react'), 'LICENSE') },
]

const SOURCES: Record<string, Source> = {
  'kit.css': { mime: CSS, path: () => join(KIT_SRC, 'kit.css') },
  'kit.js': { mime: JS, path: () => join(KIT_SRC, 'kit.js') },
  'sdk.js': { mime: JS, path: () => join(KIT_SRC, 'sdk.js') },
  'host.js': { mime: JS, path: () => join(KIT_SRC, 'host.js') },
  'echarts.js': { mime: JS, path: () => join(pkgDir('echarts'), 'echarts.min.js') },
  'xlsx.js': { mime: JS, path: () => join(pkgRoot('xlsx'), 'dist', 'xlsx.full.min.js') },
  'ag-grid.js': { mime: JS, path: () => join(pkgRoot('ag-grid-community'), 'dist', 'ag-grid-community.min.js') },
  'reveal.js': { mime: JS, path: () => join(pkgRoot('reveal.js'), 'dist', 'reveal.js') },
  'reveal.css': { mime: CSS, path: () => join(pkgRoot('reveal.js'), 'dist', 'reveal.css') },
  'univer.js': { mime: JS, path: () => join(KIT_DIST, 'univer.js') },
  'univer.css': { mime: CSS, path: () => join(KIT_DIST, 'univer.css') },
  'whiteboard.js': { mime: JS, path: () => join(KIT_DIST, 'whiteboard.js') },
  'whiteboard.css': { mime: CSS, path: () => join(KIT_DIST, 'whiteboard.css') },
  'inter.woff2': {
    mime: 'font/woff2',
    path: () => join(pkgDir('@fontsource-variable/inter/LICENSE'), 'files', 'inter-latin-wght-normal.woff2'),
  },
  'inter-latin-ext.woff2': {
    mime: 'font/woff2',
    path: () => join(pkgDir('@fontsource-variable/inter/LICENSE'), 'files', 'inter-latin-ext-wght-normal.woff2'),
  },
  'mono.woff2': {
    mime: 'font/woff2',
    path: () => join(pkgDir('@fontsource/jetbrains-mono/LICENSE'), 'files', 'jetbrains-mono-latin-400-normal.woff2'),
  },
  'LICENSES.txt': { mime: 'text/plain; charset=utf-8', path: () => LICENSES.map((l) => l.file()) },
}

/** The kit's files, by name (the bundles' chunks and tldraw's assets are served under their directories too). */
export const KIT_FILES = Object.keys(SOURCES)

const MIMES: Record<string, string> = {
  '.js': JS,
  '.mjs': JS,
  '.css': CSS,
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

/** A file under a directory, by a relative name: never outside it, only types the kit serves. */
function under(dir: string, rel: string): Source | null {
  if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.split('/').some((p) => p === '..' || p === '' || p === '.'))
    return null
  const full = normalize(join(dir, rel))
  if (!full.startsWith(dir + sep)) return null
  const mime = MIMES[extname(full).toLowerCase()]
  return mime ? { mime, path: () => full } : null
}

/** Directories of the kit: the bundles' lazy chunks, and tldraw's fonts, icons and translations. */
function dirSource(name: string): Source | null {
  if (name.startsWith('chunks/')) return under(join(KIT_DIST, 'chunks'), name.slice('chunks/'.length))
  if (name.startsWith('tldraw/')) {
    const rel = name.slice('tldraw/'.length)
    if (!/^(fonts|icons|translations|embed-icons)\//.test(rel)) return null
    return under(pkgRoot('@tldraw/assets'), rel)
  }
  return null
}

const cache = new Map<string, { bytes: Uint8Array; mime: string }>()

/** A kit file's bytes and type (`kit.css`, `kit.js`, `univer.js`, `tldraw/fonts/…`, …), or null. */
export function kitAsset(path: string): { bytes: Uint8Array; mime: string } | null {
  const name = path.replace(/^\/+/, '')
  const hit = cache.get(name)
  if (hit) return hit
  let src: Source | null
  try {
    src = Object.hasOwn(SOURCES, name) ? SOURCES[name]! : dirSource(name)
  } catch {
    return null
  }
  if (!src) return null
  let bytes: Uint8Array
  try {
    const p = src.path()
    if (Array.isArray(p)) {
      const text = p
        .map((f, i) => `${'='.repeat(78)}\n${LICENSES[i]!.head}\n${'='.repeat(78)}\n\n${readFileSync(f, 'utf8').trim()}\n`)
        .join('\n\n')
      bytes = new TextEncoder().encode(
        `Third-party assets of the vegan artifact kit ${KIT_VERSION}, served under _kit/.\n\n${text}`,
      )
    } else bytes = new Uint8Array(readFileSync(p))
  } catch {
    return null
  }
  const out = { bytes, mime: src.mime }
  // Bundles may be built after startup: cache only what exists.
  cache.set(name, out)
  return out
}
