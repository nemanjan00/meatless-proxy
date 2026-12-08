import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The design kit (docs/spec.md#artifacts), served from the artifact origin under every version's path
 * (`<version path>/_kit/<file>`), so the CSP allows it and no CDN is needed: `kit.css` (tokens, type, layout, tables,
 * forms, slides), `kit.js` (`window.kit`: theme, charts, sheets, slides, forms), `sdk.js` (`window.vegan`, the
 * runtime), `echarts.js` (Apache ECharts, loaded by `kit.chart` on demand), the fonts and `LICENSES.txt`.
 */

/** The kit's version: in its files' headers and in `window.kit.version`. */
export const KIT_VERSION = '1'

/** The reserved directory of every version: an artifact's own files can't be published there. */
export const KIT_DIR = '_kit'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const KIT_SRC = join(here, '..', 'kit')

const pkgDir = (entry: string) => dirname(require.resolve(entry))

interface Source {
  mime: string
  path: () => string | string[]
}

const CSS = 'text/css; charset=utf-8'
const JS = 'text/javascript; charset=utf-8'

const SOURCES: Record<string, Source> = {
  'kit.css': { mime: CSS, path: () => join(KIT_SRC, 'kit.css') },
  'kit.js': { mime: JS, path: () => join(KIT_SRC, 'kit.js') },
  'sdk.js': { mime: JS, path: () => join(KIT_SRC, 'sdk.js') },
  'host.js': { mime: JS, path: () => join(KIT_SRC, 'host.js') },
  'echarts.js': { mime: JS, path: () => join(pkgDir('echarts'), 'echarts.min.js') },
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
  'LICENSES.txt': {
    mime: 'text/plain; charset=utf-8',
    path: () => [
      join(pkgDir('@fontsource-variable/inter/LICENSE'), 'LICENSE'),
      join(pkgDir('@fontsource/jetbrains-mono/LICENSE'), 'LICENSE'),
      join(dirname(pkgDir('echarts')), 'LICENSE'),
    ],
  },
}

/** The kit's files, by name. */
export const KIT_FILES = Object.keys(SOURCES)

const LICENSE_HEADS = [
  'Inter (fonts: inter.woff2, inter-latin-ext.woff2), via @fontsource-variable/inter: SIL Open Font License 1.1',
  'JetBrains Mono (font: mono.woff2), via @fontsource/jetbrains-mono: SIL Open Font License 1.1',
  'Apache ECharts (echarts.js): Apache License 2.0',
]

const cache = new Map<string, { bytes: Uint8Array; mime: string }>()

/** A kit file's bytes and type (`kit.css`, `kit.js`, `sdk.js`, `echarts.js`, `inter.woff2`, …), or null. */
export function kitAsset(path: string): { bytes: Uint8Array; mime: string } | null {
  const name = path.replace(/^\/+/, '')
  if (!Object.hasOwn(SOURCES, name)) return null
  const hit = cache.get(name)
  if (hit) return hit
  const src = SOURCES[name]!
  let bytes: Uint8Array
  try {
    const p = src.path()
    if (Array.isArray(p)) {
      const text = p
        .map((f, i) => `${'='.repeat(78)}\n${LICENSE_HEADS[i]}\n${'='.repeat(78)}\n\n${readFileSync(f, 'utf8').trim()}\n`)
        .join('\n\n')
      bytes = new TextEncoder().encode(
        `Third-party assets of the vegan artifact kit ${KIT_VERSION}, served under _kit/.\n\n${text}`,
      )
    } else bytes = new Uint8Array(readFileSync(p))
  } catch {
    return null
  }
  const out = { bytes, mime: src.mime }
  cache.set(name, out)
  return out
}
