import type { ReactNode } from 'react'
import { cn } from '@/lib/utils.ts'

/**
 * The building blocks of a settings screen (Settings, an app's settings), as Linear lays them out
 * (docs/stylebook.md#forms): a section is a heading with one line of help, then a card of rows; a row is the
 * label and its help on the left and the control on the right, or, for a box of text, the control under them.
 */

/** A section: its heading (13 px, primary), one line of help in text tertiary, actions on the right. */
export function SettingsSection({
  title,
  description,
  actions,
  children,
  className,
  testId,
}: {
  title?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  className?: string
  testId?: string
}) {
  return (
    <section className={cn('flex min-w-0 flex-col gap-3', className)} data-testid={testId}>
      {(title || description || actions) && (
        <header className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1">
            {title && <h3 className="text-mini font-medium text-foreground">{title}</h3>}
            {description && <p className="mt-0.5 max-w-[640px] text-mini text-fg-tertiary">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  )
}

/** The card a section's rows sit in: bg card, a hairline between rows, 12 px radius. */
export function SettingsCard({ children, className, testId }: { children: ReactNode; className?: string; testId?: string }) {
  return (
    <div className={cn('min-w-0 divide-y overflow-hidden rounded-xl border bg-card', className)} data-testid={testId}>
      {children}
    </div>
  )
}

/**
 * One setting. Inline (switches, selects, short inputs): the label and help on the left, the control on the
 * right, on a phone too. `stacked` (text areas, lists): always under them, full width.
 */
export function SettingsRow({
  label,
  hint,
  htmlFor,
  children,
  stacked,
  className,
  testId,
}: {
  label: ReactNode
  hint?: ReactNode
  htmlFor?: string
  children?: ReactNode
  stacked?: boolean
  className?: string
  testId?: string
}) {
  const head = (
    <div className="min-w-0 flex-1">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="block text-mini text-foreground">
          {label}
        </label>
      ) : (
        <div className="text-mini text-foreground">{label}</div>
      )}
      {hint && <div className="mt-0.5 text-micro text-fg-tertiary">{hint}</div>}
    </div>
  )
  return (
    <div
      className={cn(
        'flex min-w-0 px-4 py-3',
        stacked ? 'flex-col gap-2' : 'flex-row items-center justify-between gap-4 sm:gap-6',
        className,
      )}
      data-testid={testId}
    >
      {head}
      {children !== undefined && (
        <div className={cn('min-w-0', stacked ? 'w-full' : 'flex max-w-[60%] shrink-0 items-center justify-end gap-2')}>
          {children}
        </div>
      )}
    </div>
  )
}

/** A notice inside a settings screen: a tinted box for a warning or something to do next. */
export function SettingsNote({
  tone = 'info',
  children,
  className,
  testId,
}: {
  tone?: 'info' | 'warning' | 'error'
  children: ReactNode
  className?: string
  testId?: string
}) {
  return (
    <div
      className={cn(
        'rounded-lg border px-3 py-2 text-mini text-fg-secondary',
        tone === 'info' && 'border-[var(--border)] bg-level-1',
        tone === 'warning' && 'border-[#fc7840]/40 bg-[#fc7840]/10',
        tone === 'error' && 'border-[var(--red)]/40 bg-[var(--red)]/10',
        className,
      )}
      role={tone === 'info' ? undefined : 'status'}
      data-testid={testId}
    >
      {children}
    </div>
  )
}
