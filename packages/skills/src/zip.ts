import { LimitError, ValidationError } from '@mp/core'
import { unzipSync } from 'fflate'

/** What a zip may take to read: it is checked before anything is unpacked. */
export interface ZipLimits {
  files: number
  fileBytes: number
  totalBytes: number
}

export interface ZipFile {
  /** Its path in the archive, with `/` separators, in the usual (NFC) Unicode form. */
  path: string
  bytes: Uint8Array
}

/**
 * Zips made by macOS hold UTF-8 names without saying so, and are then read as Latin-1: such a name (every character
 * a byte, and valid UTF-8 together) is read again. macOS also splits accented letters in two, hence NFC.
 */
export function zipName(name: string): string {
  let out = name
  // biome-ignore lint/suspicious/noControlCharactersInRegex: every byte value is meant
  if (/[\u0080-\u00ff]/.test(name) && /^[\u0000-\u00ff]*$/.test(name)) {
    try {
      out = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(name, (c) => c.charCodeAt(0)))
    } catch {
      // Really Latin-1.
    }
  }
  return out.normalize('NFC').replace(/\\/g, '/')
}

/** Files computers leave behind, and version control: never part of a pack. */
const JUNK_RE = /(^|\/)(__MACOSX|\.git|node_modules)\/|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/

/** The files of a zip. `ValidationError` when it isn't one, `LimitError` when it holds too much. */
export function readZip(bytes: Uint8Array, limits: ZipLimits): ZipFile[] {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new ValidationError('that is not a zip file')
  let files = 0
  let total = 0
  let unpacked: Record<string, Uint8Array>
  try {
    unpacked = unzipSync(bytes, {
      filter: (f) => {
        const path = zipName(f.name)
        if (path.endsWith('/') || JUNK_RE.test(path)) return false
        const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`
        if (++files > limits.files) throw new LimitError(`the zip holds more than ${limits.files} files`)
        if (f.originalSize > limits.fileBytes) throw new LimitError(`${path} is larger than ${mb(limits.fileBytes)}`)
        total += f.originalSize
        if (total > limits.totalBytes) throw new LimitError(`the zip holds more than ${mb(limits.totalBytes)} unpacked`)
        return true
      },
    })
  } catch (e) {
    if (e instanceof LimitError) throw e
    throw new ValidationError(`the zip can't be read: ${e instanceof Error ? e.message : String(e)}`)
  }
  return Object.entries(unpacked).map(([name, content]) => ({ path: zipName(name), bytes: content }))
}
