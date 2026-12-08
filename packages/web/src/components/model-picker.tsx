import type { ModelList } from '@mp/api'
import { Check, ChevronsUpDown, CircleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button.tsx'
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.tsx'
import { isListed, modelDetail, useModels } from '@/lib/models.ts'
import { cn } from '@/lib/utils.ts'

export const NOT_LISTED = "not in the provider's list"

/**
 * A model field: picks from the provider's models (`GET /api/models`) with search, and still takes any typed
 * name, since providers serve models they don't list. A name the list doesn't have is marked. With `defaultLabel`
 * the field is optional: the first option clears it (the value `''`), shown with the deployment default.
 */
export function ModelPicker({
  id,
  value,
  onChange,
  defaultLabel,
  placeholder = 'Pick a model',
  hint,
  compact = false,
  className,
  'aria-label': ariaLabel,
  models: given,
}: {
  id?: string
  value: string
  onChange(value: string): void
  /** e.g. "Deployment default": offers clearing the field, and is what an empty field shows. */
  defaultLabel?: string
  /** What an empty field without `defaultLabel` shows. */
  placeholder?: string
  /** A short note next to a model, e.g. "no price yet". */
  hint?(model: string): ReactNode
  /** A small trigger (in table rows): an unlisted name is marked with an icon instead of a line under it. */
  compact?: boolean
  className?: string
  'aria-label'?: string
  /** For tests and stories; loaded from the API otherwise. */
  models?: ModelList
}) {
  const loaded = useModels()
  const list = given ?? loaded
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const current = value.trim()
  const listed = isListed(current, list)
  const typed = search.trim()
  const deployment = list?.defaultModel ?? null

  const pick = (v: string) => {
    onChange(v)
    setOpen(false)
    setSearch('')
  }

  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o)
          if (!o) setSearch('')
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-label={ariaLabel}
            data-value={current}
            className={cn('w-full justify-between gap-2 px-2.5 font-normal', compact && 'h-7')}
          >
            <span className={cn('min-w-0 flex-1 truncate text-left', current ? 'font-mono text-micro' : 'text-fg-tertiary')}>
              {current ||
                (defaultLabel ? (
                  <>
                    {defaultLabel}
                    {deployment && <span className="ml-1.5 font-mono text-micro text-fg-quaternary">{deployment}</span>}
                  </>
                ) : (
                  placeholder
                ))}
            </span>
            {compact && listed === false && (
              <span title={NOT_LISTED} className="flex" data-testid="model-not-listed">
                <CircleAlert className="text-[var(--orange)]" />
              </span>
            )}
            <ChevronsUpDown className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-72 p-0" data-testid="model-picker">
          <Command>
            <CommandInput placeholder="Search or type a model name…" value={search} onValueChange={setSearch} />
            <CommandList>
              {defaultLabel && (
                <CommandGroup>
                  <CommandItem value={`\u0000default ${defaultLabel}`} onSelect={() => pick('')}>
                    <Check className={cn(current ? 'opacity-0' : 'opacity-100')} />
                    <span className="min-w-0 flex-1 truncate">{defaultLabel}</span>
                    {deployment && <span className="truncate font-mono text-micro text-fg-quaternary">{deployment}</span>}
                  </CommandItem>
                </CommandGroup>
              )}
              {list && list.models.length > 0 && (
                <CommandGroup heading="Provider's models">
                  {list.models.map((m) => {
                    const detail = modelDetail(m)
                    const note = hint?.(m.id)
                    return (
                      <CommandItem key={m.id} value={m.id} keywords={m.name ? [m.name] : []} onSelect={() => pick(m.id)}>
                        <Check className={cn(current === m.id ? 'opacity-100' : 'opacity-0')} />
                        <span className="min-w-0 flex-1 truncate font-mono text-micro">{m.id}</span>
                        {m.id === deployment && <span className="text-micro text-fg-tertiary">default</span>}
                        {note && <span className="text-micro text-fg-tertiary">{note}</span>}
                        {detail && <span className="shrink-0 text-micro text-fg-quaternary">{detail}</span>}
                      </CommandItem>
                    )
                  })}
                </CommandGroup>
              )}
              {typed && !list?.models.some((m) => m.id === typed) && (
                <CommandGroup forceMount>
                  <CommandItem forceMount value={`\u0000custom ${typed}`} onSelect={() => pick(typed)}>
                    <span className="min-w-0 flex-1 truncate">
                      Use <span className="font-mono text-micro">{typed}</span>
                    </span>
                    {list && list.models.length > 0 && <span className="text-micro text-fg-quaternary">{NOT_LISTED}</span>}
                  </CommandItem>
                </CommandGroup>
              )}
              {!list && <div className="px-3 py-2 text-micro text-fg-tertiary">Loading models…</div>}
              {list && !list.models.length && (
                <div className="px-3 py-2 text-micro text-fg-tertiary">
                  The provider&apos;s model list isn&apos;t available{list.reason ? ` (${list.reason})` : ''}. Type a model name.
                </div>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {!compact && listed === false && <span className="text-micro text-[var(--orange)]">{NOT_LISTED}</span>}
    </div>
  )
}
