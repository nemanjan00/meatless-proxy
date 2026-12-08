import { MoreHorizontal } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { cn } from '@/lib/utils.ts'

/** One action on a row: a button, or a link with `to`. */
export interface RowAction {
  label: string
  icon?: ReactNode
  onSelect?: () => void
  to?: string
  /** Red, and last in the phone menu after a separator. */
  destructive?: boolean
  disabled?: boolean
  /** On a wide screen: only the icon (with the label as its tooltip), for actions that are obvious from it. */
  iconOnly?: boolean
}

/**
 * A row's actions, the same on every list (docs/stylebook.md#phone-patterns): on a wide screen, small ghost
 * buttons with an icon and a label (aligned at the end of the row); on a phone, one ⋯ button that opens a menu
 * with all of them. `label` names the row for screen readers ("Actions for Nightly report").
 */
export function RowActions({
  actions,
  label,
  className,
  menu,
}: {
  actions: RowAction[]
  label: string
  className?: string
  /** Always the ⋯ menu, wide screens too (rows with several quiet actions, like a secret's). */
  menu?: boolean
}) {
  const mobile = useIsMobile() || !!menu
  const shown = actions.filter(Boolean)
  if (!shown.length) return null
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation()
  if (mobile) {
    const safe = shown.filter((a) => !a.destructive)
    const danger = shown.filter((a) => a.destructive)
    const item = (a: RowAction) =>
      a.to ? (
        <DropdownMenuItem key={a.label} asChild disabled={a.disabled}>
          <Link to={a.to}>
            {a.icon}
            {a.label}
          </Link>
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem
          key={a.label}
          disabled={a.disabled}
          onSelect={() => a.onSelect?.()}
          className={cn(a.destructive && 'text-[var(--red)] focus:text-[var(--red)]')}
        >
          {a.icon}
          {a.label}
        </DropdownMenuItem>
      )
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps a tap on the menu from opening the row
      <span className={cn('inline-flex shrink-0', className)} onClick={stop}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={label} data-testid="row-actions-menu" className="text-fg-tertiary">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {safe.map(item)}
            {safe.length > 0 && danger.length > 0 && <DropdownMenuSeparator />}
            {danger.map(item)}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    )
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: keeps a click on an action from opening the row
    <span className={cn('inline-flex shrink-0 items-center justify-end gap-0.5', className)} onClick={stop}>
      {shown.map((a) => {
        const cls = cn(
          'h-7 gap-1 px-1.5 text-micro text-fg-tertiary hover:text-foreground',
          a.destructive && 'hover:text-[var(--red)]',
          a.iconOnly && 'w-7 px-0',
        )
        const body = (
          <>
            {a.icon}
            {a.iconOnly ? <span className="sr-only">{a.label}</span> : <span>{a.label}</span>}
          </>
        )
        const button = a.to ? (
          <Button key={a.label} variant="ghost" size="sm" asChild className={cls} disabled={a.disabled}>
            <Link to={a.to} aria-label={a.iconOnly ? a.label : undefined}>
              {body}
            </Link>
          </Button>
        ) : (
          <Button
            key={a.label}
            variant="ghost"
            size="sm"
            className={cls}
            disabled={a.disabled}
            onClick={() => a.onSelect?.()}
            aria-label={a.iconOnly ? a.label : undefined}
          >
            {body}
          </Button>
        )
        if (!a.iconOnly) return button
        return (
          <Tooltip key={a.label}>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent>{a.label}</TooltipContent>
          </Tooltip>
        )
      })}
    </span>
  )
}
