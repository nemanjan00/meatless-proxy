import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The kit's bundles (docs/spec.md#design-kit): the libraries that ship no browser build of their own, bundled with
 * esbuild into `kit/dist/` and served under `_kit/` like the rest of the kit. Each is loaded only by the type that
 * needs it: `univer.js`/`univer.css` (sheets) and `whiteboard.js`/`whiteboard.css` (whiteboards: tldraw and the
 * sync client). ES modules (kit.js imports them), their lazy parts under `chunks/`. Built by `npm run build:kit -w
 * @mp/artifacts` (the Docker image does it), else on demand at startup (`prepareKit`).
 */

const here = dirname(fileURLToPath(import.meta.url))
/** Where the bundles are written (git-ignored). */
export const KIT_DIST = join(here, '..', 'kit', 'dist')

export interface KitBundle {
  /** The entry, relative to `src/bundles/`. */
  entry: string
  /** The output's base name: `<name>.js` and, when it imports CSS, `<name>.css`. */
  name: string
}

export const KIT_BUNDLES: readonly KitBundle[] = [
  { entry: 'univer.ts', name: 'univer' },
  { entry: 'whiteboard.tsx', name: 'whiteboard' },
]

/** The files the bundles produce, for `kitAsset`. */
export const KIT_BUNDLE_FILES = KIT_BUNDLES.flatMap((b) => [`${b.name}.js`, `${b.name}.css`])

const built = (b: KitBundle) => existsSync(join(KIT_DIST, `${b.name}.js`))

/** Whether every bundle is built. */
export const kitBundlesBuilt = () => KIT_BUNDLES.every(built)

export interface BuildResult {
  name: string
  bytes: number
  cssBytes: number
  ms: number
}

/**
 * Builds the bundles (all, or only the missing ones with `onlyMissing`). esbuild is imported here, so nothing pays for
 * it unless a bundle is built.
 */
export async function buildKitBundles(opts: { onlyMissing?: boolean; minify?: boolean } = {}): Promise<BuildResult[]> {
  const esbuild = await import('esbuild')
  mkdirSync(KIT_DIST, { recursive: true })
  const out: BuildResult[] = []
  for (const b of KIT_BUNDLES) {
    if (opts.onlyMissing && built(b)) continue
    const t = Date.now()
    await esbuild.build({
      entryPoints: { [b.name]: join(here, 'bundles', b.entry) },
      outdir: KIT_DIST,
      bundle: true,
      // ES modules, split: what a bundle loads lazily (Univer's hyphenation tables) is a chunk of its own.
      format: 'esm',
      splitting: true,
      chunkNames: 'chunks/[name]-[hash]',
      platform: 'browser',
      target: ['es2022'],
      minify: opts.minify !== false,
      legalComments: 'none',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.ttf': 'dataurl' },
      logLevel: 'silent',
    })
    const js = join(KIT_DIST, `${b.name}.js`)
    const css = join(KIT_DIST, `${b.name}.css`)
    out.push({
      name: b.name,
      bytes: statSync(js).size,
      cssBytes: existsSync(css) ? statSync(css).size : 0,
      ms: Date.now() - t,
    })
  }
  return out
}

let preparing: Promise<void> | null = null

/**
 * Builds the bundles that are missing (once per process): the server calls it at startup, so a checkout without
 * `build:kit` still serves sheets and whiteboards a little later. Never throws: a page whose bundle is missing falls
 * back (sheets) or says it can't load (whiteboards).
 */
export function prepareKit(log?: { info(m: string, f?: object): void; warn(m: string, f?: object): void }): Promise<void> {
  if (kitBundlesBuilt()) return Promise.resolve()
  preparing ??= buildKitBundles({ onlyMissing: true }).then(
    (r) => log?.info('built the artifact kit bundles', { bundles: r.map((x) => `${x.name}.js ${x.bytes} bytes`) }),
    (e) => log?.warn('could not build the artifact kit bundles', { err: e instanceof Error ? e.message : String(e) }),
  )
  return preparing
}
