# Third-party code shipped to browsers

The artifact kit (`packages/artifacts/kit`, served under every artifact's `_kit/`) bundles or serves these libraries,
each loaded only by the page type that uses it. Their licence texts are served with the kit at `_kit/LICENSES.txt`
(`packages/artifacts/src/kit.ts`); this list is for people reading the repository. The web UI's own dependencies are
in `packages/web/package.json`.

| Library | Version | Licence | Where | Used for |
|---------|---------|---------|-------|----------|
| Inter (`@fontsource-variable/inter`) | 5.3 | SIL OFL 1.1 | `_kit/inter*.woff2` | Text |
| JetBrains Mono (`@fontsource/jetbrains-mono`) | 5.3 | SIL OFL 1.1 | `_kit/mono.woff2` | Code |
| Apache ECharts (`echarts`) | 6.1 | Apache-2.0 | `_kit/echarts.js` | Charts (`data` pages, `kit.chart`) |
| Univer (`@univerjs/presets`, `@univerjs/preset-sheets-core` and the `@univerjs/*` packages they use) | 1.6 | Apache-2.0 | `_kit/univer.js`, `univer.css`, `chunks/` (bundle) | Sheets: grid and formula engine |
| SheetJS Community Edition (`xlsx`, from npm) | 0.18.5 | Apache-2.0 | `_kit/xlsx.js`; the server too | `.xlsx` downloads; reading published `.xlsx`/`.xls`/`.ods` files |
| AG Grid Community (`ag-grid-community`) | 36.3 | MIT | `_kit/ag-grid.js` | Big read-only tables (`data` pages, CSV files) |
| reveal.js | 6.0 | MIT | `_kit/reveal.js`, `reveal.css` | Slides |
| Marp Core (`@marp-team/marp-core`, with `@marp-team/marpit`, markdown-it (MIT), highlight.js (BSD-3-Clause)) | 4.4 | MIT | the server (renders the HTML) | Marp decks (`marp: true`) |
| tldraw (`tldraw`, `@tldraw/*`) | 5.7 | the tldraw license (`node_modules/tldraw/LICENSE.md`); `@tldraw/tlschema` and `@tldraw/utils` MIT | `_kit/whiteboard.js`, `whiteboard.css` (bundle); the server uses `@tldraw/tlschema` and `@tldraw/utils` | Whiteboards. Production needs a license key (`TLDRAW_LICENSE_KEY`) |
| tldraw assets (`@tldraw/assets`: IBM Plex (SIL OFL 1.1), Shantell Sans (SIL OFL 1.1), icons, translations) | 5.7 | the tldraw license | `_kit/tldraw/` | Whiteboards' fonts, icons and translations |
| React, React DOM | 19.3 | MIT | in `univer.js` and `whiteboard.js` | Univer's and tldraw's UI |
| RxJS | 7.8 | Apache-2.0 | in `univer.js` | Univer |
| TipTap (`@tiptap/*`) | 3.35 | MIT | in `whiteboard.js` | tldraw's rich text |

The bundles also carry the small libraries their packages depend on (among them `decimal.js`, `lodash-es`,
`@wendellhu/redi`, `franc-min`, `sonner` and Radix UI: MIT). esbuild (MIT) builds the bundles and isn't shipped.
