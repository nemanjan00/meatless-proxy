import { cn } from '@/lib/utils.ts'

/** A time range a page can show: `24h`, `7d`, `30d`, `90d`. */
export interface RangeOption<K extends string> {
  key: K
  /** In words, for sentences and the tooltip: `7 days`. */
  label: string
}

/**
 * The range control every page uses (Triggers, Events, Usage): a segmented row of the short names,
 * `24h · 7d · 30d`, each with "Last 7 days" as its tooltip.
 */
export function RangePicker<K extends string>({
  ranges,
  value,
  onChange,
  className,
}: {
  ranges: readonly RangeOption<K>[]
  value: K
  onChange(k: K): void
  className?: string
}) {
  return (
    <fieldset className={cn('m-0 flex shrink-0 rounded-md border p-0.5', className)} aria-label="Range">
      {ranges.map((r) => (
        <button
          key={r.key}
          type="button"
          aria-pressed={value === r.key}
          title={`Last ${r.label}`}
          onClick={() => onChange(r.key)}
          className={cn(
            'h-6 rounded-sm px-2 text-micro text-fg-tertiary hover:text-foreground',
            value === r.key && 'bg-secondary text-foreground',
          )}
        >
          {r.key}
        </button>
      ))}
    </fieldset>
  )
}
