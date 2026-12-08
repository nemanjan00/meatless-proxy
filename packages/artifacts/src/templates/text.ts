/** Text helpers of the pages the harness renders: escaping, delimited text, numbers, JSON for a page's data. */

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/**
 * JSON to put inside `<script type="application/json">`: `<` (so `</script>` can't end it), `>`, `&` and the line
 * separators are escaped as `\uXXXX`, which JSON.parse reads back as they were.
 */
export const jsonForScript = (v: unknown) =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')

/** Splits delimited text into rows, with quoted fields (`"a, b"`, `""` for a quote) as in RFC 4180. */
export function parseDelimited(text: string, delimiter: string, maxRows = Number.POSITIVE_INFINITY): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = 0
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  while (i < src.length) {
    const ch = src[i]!
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"' && field === '') {
      quoted = true
      i++
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
      i++
    } else if (ch === '\n' || ch === '\r') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (rows.length >= maxRows) return rows
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1
    } else {
      field += ch
      i++
    }
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** A number from what a person typed: `1,234.5`, `$1,200`, `12%` (0.12), `(40)` (-40). NaN otherwise. */
export function parseNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN
  if (typeof v !== 'string') return Number.NaN
  let s = v.trim()
  if (!s) return Number.NaN
  let neg = false
  if (/^\(.*\)$/.test(s)) {
    neg = true
    s = s.slice(1, -1)
  }
  const pct = s.endsWith('%')
  s = s
    .replace(/%$/, '')
    .replace(/^[-+]?\s*[$€£¥]\s*/, (m) => m.replace(/[$€£¥\s]/g, ''))
    .replace(/\s*(USD|EUR|GBP)$/i, '')
  if (!/^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?(e[-+]?\d+)?$/i.test(s) || !/\d/.test(s)) return Number.NaN
  const n = Number(s.replace(/,/g, ''))
  if (!Number.isFinite(n)) return Number.NaN
  return (neg ? -n : n) / (pct ? 100 : 1)
}

const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat('en-US', o)

/**
 * A number for people: `number` (default), `integer`, `compact` (1.2K), `percent` (0.12 → 12%), `percent:1`,
 * `currency` / `currency:EUR`, `decimal:2`. The same formats as `kit.format.number` in the browser.
 */
export function formatNumber(n: number, format?: string): string {
  if (!Number.isFinite(n)) return String(n)
  const [kind, arg] = String(format || 'number').split(':')
  switch (kind) {
    case 'integer':
      return nf({ maximumFractionDigits: 0 }).format(n)
    case 'compact':
      return nf({ notation: 'compact', maximumFractionDigits: 1 }).format(n)
    case 'percent':
      return nf({ style: 'percent', maximumFractionDigits: arg ? Number(arg) : 1 }).format(n)
    case 'currency':
      try {
        return nf({ style: 'currency', currency: (arg || 'USD').toUpperCase(), maximumFractionDigits: 2 }).format(n)
      } catch {
        return nf({ maximumFractionDigits: 2 }).format(n)
      }
    case 'decimal': {
      const d = Math.min(10, Math.max(0, Number(arg || 2)))
      return nf({ minimumFractionDigits: d, maximumFractionDigits: d }).format(n)
    }
    default:
      return nf({ maximumFractionDigits: Math.abs(n) >= 1 ? 2 : 4 }).format(n)
  }
}

/** A date for a byline: `8 December 2026`. */
export function formatDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return undefined
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** A slug for an id: lowercase letters, digits and dashes. */
export const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)

/** The text of a piece of rendered (escaped) HTML. */
export const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
