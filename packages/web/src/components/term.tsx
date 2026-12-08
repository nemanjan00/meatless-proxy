import { CircleHelp } from 'lucide-react'
import type { ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { CONCEPTS, type Concept, eventLabel, sourceLabel } from '@/lib/glossary.ts'
import { cn } from '@/lib/utils.ts'

/** A small "what's this?" next to a concept's name: its one-line explanation on hover or focus. */
export function TermHint({ concept, className }: { concept: Concept; className?: string }) {
  const t = CONCEPTS[concept]
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`What’s “${t.label}”?`}
          className={cn('inline-flex shrink-0 align-[-2px] text-fg-quaternary hover:text-fg-secondary', className)}
          onClick={(e) => e.stopPropagation()}
        >
          <CircleHelp className="size-3" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64 text-micro">{t.explain}</TooltipContent>
    </Tooltip>
  )
}

/** A concept's friendly name, with its "what's this?" hover. */
export function TermLabel({ concept, children, className }: { concept: Concept; children?: ReactNode; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1', className)}>
      {children ?? CONCEPTS[concept].label}
      <TermHint concept={concept} />
    </span>
  )
}

/** A friendly name with the raw id it stands for in its tooltip. */
export function Raw({ raw, children, className }: { raw: string; children: ReactNode; className?: string }) {
  return (
    <span title={raw} className={className}>
      {children}
    </span>
  )
}

/** An event source in words (`mcp:slack` → Slack), the raw source on hover. */
export function SourceName({ source, className }: { source: string; className?: string }) {
  return (
    <Raw raw={source} className={className}>
      {sourceLabel(source)}
    </Raw>
  )
}

/** An event type in words (`message.posted` → Message posted), the raw type on hover. */
export function EventName({ type, className }: { type: string; className?: string }) {
  return (
    <Raw raw={type} className={className}>
      {eventLabel(type)}
    </Raw>
  )
}
