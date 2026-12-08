import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button.tsx'
import { parseDelimited, sortRows } from '@/lib/files.ts'
import { cn } from '@/lib/utils.ts'

/** Rows of a table shown at first (and added by "Show more"). */
const TABLE_PAGE = 500

/**
 * A CSV or TSV file as a table: the first row is the header (sticky), a click on a column sorts by it
 * (ascending, descending, back to the file's order), numbers as numbers.
 */
export function DelimitedTable({ text, sep }: { text: string; sep: ',' | '\t' }) {
  const rows = useMemo(() => parseDelimited(text, sep), [text, sep])
  const [sort, setSort] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null)
  const [shown, setShown] = useState(TABLE_PAGE)
  const [head, body] = useMemo(() => [rows[0] ?? [], rows.slice(1)] as const, [rows])
  const width = Math.max(head.length, ...body.slice(0, 1000).map((r) => r.length))
  const sorted = useMemo(() => (sort ? sortRows(body, sort.col, sort.dir) : body), [body, sort])
  const cycle = (col: number) =>
    setSort((s) => (s?.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null))
  if (!rows.length) return <p className="py-6 text-center text-fg-tertiary">An empty table.</p>
  return (
    <div className="flex flex-col gap-2">
      <div className="max-h-[70vh] overflow-auto rounded-xl border bg-level-1" data-testid="csv-table">
        <table className="w-max min-w-full border-separate border-spacing-0 text-mini">
          <thead>
            <tr>
              <th className="sticky top-0 left-0 z-20 w-10 border-b bg-level-2 px-2 text-right font-normal text-micro text-fg-quaternary">
                #
              </th>
              {Array.from({ length: width }, (_, i) => {
                const active = sort?.col === i
                return (
                  <th
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    key={i}
                    aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className="sticky top-0 z-10 border-b border-l bg-level-2 p-0 text-left font-medium text-fg-secondary"
                  >
                    <button
                      type="button"
                      onClick={() => cycle(i)}
                      className="flex h-8 w-full items-center gap-1 px-3 text-left whitespace-nowrap hover:text-foreground"
                    >
                      {head[i] || <span className="text-fg-quaternary">column {i + 1}</span>}
                      {active &&
                        (sort.dir === 'asc' ? (
                          <ArrowUp className="size-3 text-fg-tertiary" />
                        ) : (
                          <ArrowDown className="size-3 text-fg-tertiary" />
                        ))}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, shown).map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity
              <tr key={i} className="hover:bg-secondary/60">
                <td className="sticky left-0 border-b bg-level-1 px-2 text-right font-mono text-micro text-fg-quaternary">
                  {i + 1}
                </td>
                {Array.from({ length: width }, (_, j) => (
                  <td
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    key={j}
                    className="h-8 max-w-[28rem] truncate border-b border-l px-3 text-fg-secondary"
                    title={(r[j] ?? '').length > 40 ? r[j] : undefined}
                  >
                    {r[j] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 text-micro text-fg-tertiary">
        <span data-testid="csv-count">
          {body.length.toLocaleString('en-US')} {body.length === 1 ? 'row' : 'rows'} · {width}{' '}
          {width === 1 ? 'column' : 'columns'}
        </span>
        {body.length > shown && (
          <Button variant="ghost" size="xs" onClick={() => setShown((n) => n + TABLE_PAGE)}>
            Show {Math.min(TABLE_PAGE, body.length - shown)} more
          </Button>
        )}
      </div>
    </div>
  )
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }

/** A JSON value as a collapsible tree: the first two levels open, a click on a key opens or closes it. */
export function JsonTree({ value }: { value: unknown }) {
  return (
    <div className="overflow-auto rounded-xl border bg-level-1 p-3 font-mono text-micro leading-5" data-testid="json-tree">
      <JsonNode value={value as Json} depth={0} />
    </div>
  )
}

const scalar = (v: Json): ReactNode => {
  if (v === null) return <span className="text-[#fc7840]">null</span>
  if (typeof v === 'boolean') return <span className="text-[#fc7840]">{String(v)}</span>
  if (typeof v === 'number') return <span className="text-[#4ea7fc]">{v}</span>
  return <span className="break-all text-[#27a644]">{JSON.stringify(v)}</span>
}

function JsonNode({ name, value, depth, last = true }: { name?: string; value: Json; depth: number; last?: boolean }) {
  const [open, setOpen] = useState(depth < 3)
  const comma = last ? '' : ','
  const label = name !== undefined && (
    <span className="text-fg-secondary">
      {JSON.stringify(name)}:{'\u00a0'}
    </span>
  )
  if (value === null || typeof value !== 'object')
    return (
      <div className="pl-4">
        {label}
        {scalar(value)}
        {comma}
      </div>
    )
  const array = Array.isArray(value)
  const entries: [string | undefined, Json][] = array ? value.map((v) => [undefined, v]) : Object.entries(value)
  const [o, c] = array ? ['[', ']'] : ['{', '}']
  if (!entries.length)
    return (
      <div className="pl-4">
        {label}
        {o}
        {c}
        {comma}
      </div>
    )
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center text-left hover:text-foreground"
      >
        <ChevronRight className={cn('size-3 w-4 text-fg-quaternary transition-quick', open && 'rotate-90')} />
        {label}
        {o}
        {!open && (
          <span className="text-fg-quaternary">
            {'\u00a0'}
            {entries.length} {array ? (entries.length === 1 ? 'item' : 'items') : entries.length === 1 ? 'key' : 'keys'} {c}
            {comma}
          </span>
        )}
      </button>
      {open && (
        <>
          <div className="ml-[7px] border-l pl-2">
            {entries.map(([k, v], i) => (
              <JsonNode key={k ?? i} name={k} value={v} depth={depth + 1} last={i === entries.length - 1} />
            ))}
          </div>
          <div className="pl-4">
            {c}
            {comma}
          </div>
        </>
      )}
    </div>
  )
}
