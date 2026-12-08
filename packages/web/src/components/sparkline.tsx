import { cn } from '@/lib/utils.ts'

/**
 * A tiny bar sparkline (inline SVG, no chart library: a table has one per row). Values are summed into at most
 * `bars` bars so a week of hours still reads; zero bars are a faint baseline tick.
 */
export function Sparkline({
  values,
  bars = 28,
  className,
  label,
  tone = 'var(--chart-1)',
}: {
  values: number[]
  bars?: number
  className?: string
  /** For screen readers, e.g. "12 fires over 7 days". */
  label: string
  tone?: string
}) {
  const per = Math.max(1, Math.ceil(values.length / bars))
  const sums: number[] = []
  for (let i = 0; i < values.length; i += per) sums.push(values.slice(i, i + per).reduce((a, b) => a + b, 0))
  const max = Math.max(1, ...sums)
  const w = 2
  const gap = 1
  const h = 16
  return (
    <svg
      role="img"
      aria-label={label}
      width={sums.length * (w + gap)}
      height={h}
      viewBox={`0 0 ${sums.length * (w + gap)} ${h}`}
      className={cn('shrink-0', className)}
    >
      {sums.map((v, i) => {
        const bh = v ? Math.max(2, Math.round((v / max) * h)) : 1
        return (
          <rect
            // biome-ignore lint/suspicious/noArrayIndexKey: bars are positional
            key={i}
            x={i * (w + gap)}
            y={h - bh}
            width={w}
            height={bh}
            rx={0.5}
            fill={v ? tone : 'var(--border)'}
          />
        )
      })}
    </svg>
  )
}
