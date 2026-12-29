import type { ArtifactCapabilities } from '@mp/api'
import type { Dashboard } from './panels.ts'

export type TemplateType = 'data' | 'doc' | 'sheet' | 'slides' | 'form' | 'whiteboard'

/** What the employee gave for a type. */
export interface TemplateInput {
  /** Markdown (doc, slides), a spec object or its JSON (data, form, sheet), CSV/TSV text (sheet). */
  content?: unknown
  /** The name of the file the content came from (`report.md`, `export.csv`), when it came from one. */
  fileName?: string
  /** Type options: sheet `{ columns?, key?, editable? }`, data `{ live? }`, slides `{ aspect? }`, form `{ … }`. */
  options?: Record<string, unknown>
}

/** The files to store for a version of a typed artifact, and what its page may do at run time. */
export interface PreparedTemplate {
  kind: TemplateType
  /** The entry file holding the data: `index.md` (doc), `data.json`, `sheet.json`, `slides.md`, `form.json`. */
  entry: string
  files: { path: string; bytes: Uint8Array }[]
  /** Capabilities the type needs (a form's submissions collection, an editable sheet's cells). */
  capabilities?: ArtifactCapabilities
  /** Live panels (`data`): the publisher binds their queries and puts the result in the entry file. */
  dashboard?: Dashboard
}

export interface RenderContext {
  title: string
  description?: string
  /** The employee's name, for the byline. */
  author?: string
  /** ISO: when the version was published. */
  date?: string
  version?: number
  /** The kit's URL relative to the page, e.g. `_kit/` (or `../_kit/` for a page in a directory). */
  kitBase: string
  /** The entry file's name (for downloads: `sheet.json` → `<title>.csv`). */
  entryName: string
  capabilities?: ArtifactCapabilities
  /** A relative link that downloads the entry file. */
  downloadHref?: string
  /** The tldraw license key for whiteboards (`TLDRAW_LICENSE_KEY`), when the deployment has one. */
  boardLicenseKey?: string
}

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** A spec given as an object or as its JSON. */
export function specOf(content: unknown, what: string, ValidationErrorCtor: new (m: string) => Error): Record<string, unknown> {
  let v = content
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch (e) {
      throw new ValidationErrorCtor(`${what} is JSON (an object): ${(e as Error).message}`)
    }
  }
  if (!isObj(v)) throw new ValidationErrorCtor(`${what} is an object`)
  return v
}
