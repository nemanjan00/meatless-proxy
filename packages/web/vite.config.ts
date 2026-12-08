import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { build, defineConfig, type Plugin } from 'vite'
import { shellAssets } from './src/sw/routing.ts'

const api = 'http://localhost:3000'

/**
 * The build's version: GIT_SHA (the image build passes the commit), else the checkout's commit, else
 * `dev`. Baked into the bundle as __APP_VERSION__ and written to dist/version.json, which the running
 * app checks to offer a refresh after a deployment (src/lib/app-version.ts).
 */
function buildVersion(): string {
  if (process.env.GIT_SHA?.trim()) return process.env.GIT_SHA.trim()
  try {
    return (
      execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim() || 'dev'
    )
  } catch {
    return 'dev'
  }
}

function appVersion(version: string): Plugin {
  return {
    name: 'vegan:app-version',
    config: () => ({ define: { __APP_VERSION__: JSON.stringify(version) } }),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify({ version })}\n` })
    },
  }
}

/** Files besides the shell's scripts and styles that the service worker precaches. */
const PRECACHE_EXTRA = ['/favicon.svg', '/icons/icon-192.png']

/**
 * Builds the service worker (src/sw/sw.ts) to `dist/sw.js` after the app: a classic script of its own (a
 * module worker isn't supported everywhere), at the root so its scope is the whole app. Its manifest (the
 * version, and the shell's hashed files from the built index.html) replaces `__VEGAN_SW_MANIFEST__`, so every
 * deployment's worker differs and installs.
 */
function serviceWorker(version: string): Plugin {
  let outDir = ''
  return {
    name: 'vegan:sw',
    apply: 'build',
    configResolved(c) {
      outDir = c.build.outDir.startsWith('/') ? c.build.outDir : join(c.root, c.build.outDir)
    },
    async writeBundle() {
      await build({
        configFile: false,
        logLevel: 'warn',
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          minify: true,
          lib: {
            entry: fileURLToPath(new URL('./src/sw/sw.ts', import.meta.url)),
            formats: ['iife'],
            name: 'veganServiceWorker',
            fileName: () => 'sw.js',
          },
        },
      })
      const file = join(outDir, 'sw.js')
      const manifest = {
        version,
        precache: [...shellAssets(readFileSync(join(outDir, 'index.html'), 'utf8')), ...PRECACHE_EXTRA],
      }
      const code = readFileSync(file, 'utf8')
      const placeholder = /(["'`])__VEGAN_SW_MANIFEST__\1/
      if (!placeholder.test(code)) throw new Error('vegan:sw: the manifest placeholder is missing from sw.js')
      writeFileSync(
        file,
        code.replace(placeholder, () => JSON.stringify(JSON.stringify(manifest))),
      )
    },
  }
}

const version = buildVersion()

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss(), appVersion(version), serviceWorker(version)],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': api,
      '/auth': api,
      '/healthz': api,
      '/readyz': api,
      '/ws': { target: api.replace('http', 'ws'), ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Pages are split by route (React.lazy in src/app.tsx); heavy libraries get their own chunks,
    // so a page only loads the charts or the markdown renderer when it needs them.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'charts',
              priority: 10,
              test: /node_modules[\\/](recharts|d3-[^\\/]+|victory-vendor|decimal\.js-light|es-toolkit|immer|reselect|@reduxjs|react-redux|redux)/,
            },
            {
              name: 'markdown',
              priority: 20,
              test: /node_modules[\\/](react-markdown|remark-[^\\/]+|rehype-[^\\/]+|micromark[^\\/]*|mdast-[^\\/]+|hast-[^\\/]+|unist-[^\\/]+|unified|vfile[^\\/]*|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|decode-named-character-reference|character-entities[^\\/]*|devlop|bail|trough|is-plain-obj|zwitch|longest-streak|markdown-table|ccount|escape-string-regexp|trim-lines|style-to-[^\\/]+|inline-style-parser|estree-util-[^\\/]+)/,
            },
            {
              name: 'react',
              priority: 40,
              test: /node_modules[\\/](react|react-dom|react-is|scheduler|react-router|use-sync-external-store)[\\/]/,
            },
            {
              name: 'ui',
              priority: 30,
              test: /node_modules[\\/](clsx|tailwind-merge|class-variance-authority|radix-ui|@radix-ui|cmdk|@floating-ui|lucide-react|sonner|react-resizable-panels|@tanstack|react-hook-form)/,
            },
          ],
        },
      },
    },
  },
})
