import { Sparkles } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { SidebarTrigger } from '@/components/ui/sidebar.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useAssistant, usePageTitle } from '@/lib/assistant.tsx'
import { cn } from '@/lib/utils.ts'

/** Opens and closes the assistant's sidebar (⌘J). Nothing outside the app shell. */
function AssistantButton() {
  const assistant = useAssistant()
  if (!assistant?.available) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Assistant"
          aria-pressed={assistant.open}
          onClick={assistant.toggle}
          className={cn('text-fg-tertiary', assistant.open && 'bg-secondary text-foreground')}
          data-testid="assistant-toggle"
        >
          <Sparkles />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        Assistant <Kbd>⌘</Kbd>
        <Kbd>J</Kbd>
      </TooltipContent>
    </Tooltip>
  )
}

/** A page: a 44px header bar with the title and actions, an optional filter bar, then the body. */
export function Page({
  title,
  icon,
  actions,
  filters,
  children,
  className,
}: {
  title: ReactNode
  icon?: ReactNode
  actions?: ReactNode
  filters?: ReactNode
  children: ReactNode
  className?: string
}) {
  usePageTitle(typeof title === 'string' ? title : undefined)
  return (
    <div className="flex h-svh min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
        <SidebarTrigger className="-ml-1 text-fg-tertiary md:hidden" />
        {icon && <span className="text-fg-tertiary [&_svg]:size-4">{icon}</span>}
        <h1 className="min-w-0 truncate font-medium text-foreground">{title}</h1>
        {/* On a phone the actions scroll sideways instead of pushing the assistant's button off the screen. */}
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
          {actions && (
            <div className="flex min-w-0 max-w-[60vw] items-center gap-1.5 overflow-x-auto [scrollbar-width:none] md:max-w-none md:overflow-visible">
              {actions}
            </div>
          )}
          <AssistantButton />
        </div>
      </header>
      {filters && <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5">{filters}</div>}
      <div className={cn('min-h-0 flex-1 overflow-auto', className)}>{children}</div>
    </div>
  )
}

/** A section heading inside a page or panel (12px, tertiary). */
export function SectionTitle({ children, className, actions }: { children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <div className={cn('flex items-center gap-2 text-micro font-medium text-fg-tertiary', className)}>
      <span>{children}</span>
      {actions && <span className="ml-auto flex items-center gap-1">{actions}</span>}
    </div>
  )
}
