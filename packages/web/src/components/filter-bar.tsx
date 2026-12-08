import { SlidersHorizontal } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button.tsx'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { cn } from '@/lib/utils.ts'

/**
 * A page's filter bar, the same on every list (docs/stylebook.md#phone-patterns). On a wide screen everything
 * sits in the bar: the search, the filters, then `end` (counts, page actions). On a phone the bar keeps the
 * search and `end`, and the filters move into a bottom sheet behind a **Filters** button that shows how many
 * are set; the sheet has **Clear filters** and **Done**.
 */
export function FilterBar({
  search,
  children,
  active = 0,
  searching = false,
  onClear,
  end,
  view,
  className,
  testId,
}: {
  /** The search box: always in the bar. */
  search?: ReactNode
  /** The filters: selects, toggles, chips. */
  children?: ReactNode
  /** How many filters are set (the button's badge, and whether Clear shows). */
  active?: number
  /** Something is typed in the search: Clear filters shows (and clears it too). */
  searching?: boolean
  onClear?: () => void
  /** Right-aligned, always in the bar: a count, an action. */
  end?: ReactNode
  /** How the list is shown (a sort, a grouping): right-aligned when wide, in the sheet on a phone. */
  view?: ReactNode
  className?: string
  testId?: string
}) {
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  if (!mobile)
    return (
      <div className={cn('flex w-full min-w-0 flex-wrap items-center gap-2', className)} data-testid={testId}>
        {search}
        {children}
        {(active > 0 || searching) && onClear && (
          <Button size="xs" variant="ghost" onClick={onClear}>
            Clear filters
          </Button>
        )}
        {(end || view) && (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {view}
            {end}
          </div>
        )}
      </div>
    )
  return (
    <div className={cn('flex w-full min-w-0 items-center gap-2', className)} data-testid={testId}>
      {search && <div className="min-w-0 flex-1 [&>*]:w-full">{search}</div>}
      {(children || view) && (
        <Button
          size="sm"
          variant="outline"
          className={cn('h-7 shrink-0 px-2', active > 0 && 'border-ring text-foreground')}
          onClick={() => setOpen(true)}
          aria-label={active ? `Filters, ${active} set` : 'Filters'}
          data-testid="filters-button"
        >
          <SlidersHorizontal />
          Filters
          {active > 0 && <span className="rounded-sm bg-level-3 px-1 text-tiny tabular-nums">{active}</span>}
        </Button>
      )}
      {end && <div className={cn('flex shrink-0 items-center gap-2', !search && 'ml-auto')}>{end}</div>}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom" className="max-h-[85svh] gap-0 rounded-t-xl p-0" data-testid="filter-sheet">
          <div className="border-b px-4 py-3">
            <SheetTitle className="text-title1 font-semibold">Filters</SheetTitle>
            <SheetDescription className="sr-only">Narrow down what the page shows</SheetDescription>
          </div>
          {/* Each filter on its own row, full width. */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 py-4 [&>*]:w-full [&>*]:max-w-none">
            {children}
            {view}
          </div>
          <div className="flex items-center gap-2 border-t px-4 py-3">
            {onClear && (
              <Button variant="ghost" size="sm" onClick={onClear} disabled={!active && !searching}>
                Clear filters
              </Button>
            )}
            <Button size="sm" className="ml-auto" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
