import { buildKitBundles } from './kit-build.ts'

/** `npm run build:kit -w @mp/artifacts`: builds the kit's bundles into `kit/dist/` (see kit-build.ts). */
const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`
const results = await buildKitBundles({ onlyMissing: process.argv.includes('--missing') })
for (const r of results)
  console.log(`${r.name}.js ${kb(r.bytes)}${r.cssBytes ? `, ${r.name}.css ${kb(r.cssBytes)}` : ''} (${r.ms} ms)`)
