import { ValidationError } from '@mp/core'
import { sniffImage } from '@mp/files'

const MAX_PATH = 512

/**
 * A path inside an artifact version, relative to its root: `img//chart.png` -> `img/chart.png`. Refuses `..`,
 * backslashes, control characters, empty and overlong paths, so nothing resolves outside the version.
 */
export function artifactPath(p: string): string {
  if (typeof p !== 'string') throw new ValidationError('file path must be a string')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new ValidationError('file path contains control characters')
  if (p.includes('\\')) throw new ValidationError('file path must use forward slashes')
  const parts = p.split('/').filter((s) => s !== '' && s !== '.')
  if (parts.includes('..')) throw new ValidationError('file path must not contain ..')
  const out = parts.join('/')
  if (!out) throw new ValidationError('file path is empty')
  if (out.length > MAX_PATH) throw new ValidationError(`file path is longer than ${MAX_PATH} characters`)
  return out
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  geojson: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  zip: 'application/zip',
}

export const extensionOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ''

/**
 * The type a file of an artifact is served with: by its extension (pages link to `app.js` and `style.css` by name),
 * images by their bytes when they are one, anything unknown as `application/octet-stream`.
 */
export function artifactMime(path: string, bytes?: Uint8Array): string {
  const img = bytes ? sniffImage(bytes) : null
  if (img) return img.mime
  return TYPES[extensionOf(path)] ?? 'application/octet-stream'
}

/** The kind an artifact gets from its entry file. */
export function kindOfEntry(entry: string): 'html' | 'markdown' | 'file' {
  const ext = extensionOf(entry)
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  return 'file'
}
