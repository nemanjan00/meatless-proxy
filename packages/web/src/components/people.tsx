import { isAssistantEmployee } from '@mp/api'
import { Bot, Sparkles } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar.tsx'
import { useAvatarUrl } from '@/lib/avatars.ts'
import { initials } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

const HUES = ['#5b57ee', '#4ea7fc', '#27a644', '#f0bf00', '#fc7840', '#00b8cc', '#eb5757']

/** A stable colour per name. `Meatless`, `@meatless` and `@meatless#router` share one, so an employee and its sessions match. */
export function hueFor(name: string) {
  const key = name
    .replace(/^@/, '')
    .split('#')[0]!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
  let h = 0
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length]!
}

/**
 * A person's avatar: their profile picture (from Slack) when they have one, else initials on a colour derived
 * from the name. `src` is the picture when the caller has it (null: none); else it's found by `contactId`.
 * The picture loads straight from Slack's CDN without a referrer, and initials stay while it loads or if it fails.
 */
export function PersonAvatar({
  name,
  className,
  contactId,
  src,
}: {
  name: string
  className?: string
  contactId?: string
  src?: string | null
}) {
  const known = useAvatarUrl(src === undefined ? contactId : undefined)
  const url = src === undefined ? known : (src ?? undefined)
  return (
    <Avatar className={cn('size-5', className)}>
      {url && <AvatarImage src={url} alt="" referrerPolicy="no-referrer" className="object-cover" />}
      <AvatarFallback className="text-tiny font-semibold text-white" style={{ background: hueFor(name) }}>
        {initials(name)}
      </AvatarFallback>
    </Avatar>
  )
}

/** The dashboard assistant's mark: a sparkle on the accent tint (it isn't an employee, so not the employee avatar). */
export function AssistantMark({ className, title }: { className?: string; title?: string }) {
  return (
    <span
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] bg-accent-tint text-[#828fff]',
        className,
      )}
      {...(title ? { title, role: 'img', 'aria-label': title } : { 'aria-hidden': true })}
    >
      <Sparkles className="size-[60%]" />
    </span>
  )
}

/**
 * An AI employee's avatar: a rounded square with a bot glyph (always recognisable as an AI). Given the
 * employee's `id`, the dashboard assistant (no employee record) gets its own mark instead.
 */
export function EmployeeAvatar({ name, id, className }: { name: string; id?: string; className?: string }) {
  if (isAssistantEmployee(id)) return <AssistantMark className={className} title={name} />
  return (
    <span
      className={cn('inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] text-white', className)}
      style={{ background: name === 'All' ? 'var(--fg-quaternary)' : hueFor(name) }}
      title={name}
    >
      <Bot className="size-[70%]" strokeWidth={2} />
    </span>
  )
}

export function AuthorAvatar({
  type,
  name,
  id,
  className,
}: {
  type: 'employee' | 'session' | 'person'
  name: string
  /** A person's contact id, for their picture. */
  id?: string
  className?: string
}) {
  return type === 'person' ? (
    <PersonAvatar name={name} contactId={id} className={className} />
  ) : (
    <EmployeeAvatar name={name} className={className} />
  )
}
