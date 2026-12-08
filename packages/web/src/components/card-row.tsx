import type { ReactNode } from 'react'
import { cn } from '@/lib/utils.ts'

/**
 * A list row as a card, for phones (docs/stylebook.md#phone-patterns): the title line (an icon, the title, a
 * trailing control such as a switch or the ⋯ menu), then up to a few lines of metadata in text tertiary, each
 * allowed to wrap. Wide tables turn into these below 768 px instead of scrolling sideways.
 */
export function CardRow({
  icon,
  title,
  trailing,
  meta,
  onClick,
  selected,
  className,
  testId,
}: {
  icon?: ReactNode
  title: ReactNode
  trailing?: ReactNode
  /** Lines under the title. Falsy ones are skipped. */
  meta?: ReactNode[]
  onClick?: () => void
  selected?: boolean
  className?: string
  testId?: string
}) {
  const lines = (meta ?? []).filter(Boolean)
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the title inside is the link or button for keyboards
    <div
      className={cn(
        'flex min-w-0 flex-col gap-1 rounded-xl border bg-card px-3 py-2.5',
        onClick && 'cursor-pointer active:bg-secondary',
        selected && 'border-ring',
        className,
      )}
      onClick={onClick}
      data-testid={testId}
    >
      <div className="flex min-w-0 items-center gap-2">
        {icon && <span className="flex shrink-0 items-center text-fg-tertiary [&_svg]:size-3.5">{icon}</span>}
        <div className="min-w-0 flex-1 truncate text-fg-secondary">{title}</div>
        {trailing && <div className="flex shrink-0 items-center gap-1">{trailing}</div>}
      </div>
      {lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines are positional
        <div key={i} className="min-w-0 text-micro break-words text-fg-tertiary">
          {l}
        </div>
      ))}
    </div>
  )
}
