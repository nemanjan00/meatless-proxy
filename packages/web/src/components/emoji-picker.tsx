import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Input } from '@/components/ui/input.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.tsx'
import type { PickerEmoji } from '@/lib/emoji-data.ts'

const RECENT_KEY = 'mp.emoji.recent'
const COLUMNS = 9

/** The emoji picked lately on this device, newest first. */
function recentEmoji(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, COLUMNS * 2) : []
  } catch {
    return []
  }
}

function remember(emoji: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([emoji, ...recentEmoji().filter((e) => e !== emoji)].slice(0, COLUMNS * 2)))
  } catch {
    // Private windows may refuse storage: the picker works without it.
  }
}

type Data = typeof import('@/lib/emoji-data.ts')

function Grid({ title, items, onPick }: { title: string; items: PickerEmoji[]; onPick(emoji: string): void }) {
  return (
    <section
      aria-label={title}
      // Off-screen groups aren't laid out: there are about 1,900 emoji.
      style={{ contentVisibility: 'auto', containIntrinsicSize: `auto ${24 + Math.ceil(items.length / COLUMNS) * 32}px` }}
    >
      <h3 className="px-1 pt-2 pb-1 text-micro font-medium text-fg-tertiary">{title}</h3>
      <div className="grid grid-cols-9">
        {items.map((e) => (
          <button
            key={e.emoji}
            type="button"
            data-emoji
            title={e.name}
            aria-label={e.name}
            onClick={() => onPick(e.emoji)}
            className="flex size-8 items-center justify-center rounded-md text-lg leading-none transition-quick hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
          >
            {e.emoji}
          </button>
        ))}
      </div>
    </section>
  )
}

/** Search and every emoji by group. Type to search, Enter picks the first, the arrows move. */
export function EmojiPanel({ onPick }: { onPick(emoji: string): void }) {
  const [data, setData] = useState<Data | null>(null)
  const [failed, setFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [recent] = useState(recentEmoji)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let on = true
    import('@/lib/emoji-data.ts').then(
      (d) => on && setData(d),
      () => on && setFailed(true),
    )
    return () => {
      on = false
    }
  }, [])

  const found = data && query.trim() ? data.searchEmoji(query) : null
  const pick = (emoji: string) => {
    remember(emoji)
    onPick(emoji)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
      e.preventDefault()
      if (found?.[0]) pick(found[0].emoji)
      return
    }
    const step = { ArrowDown: COLUMNS, ArrowUp: -COLUMNS, ArrowRight: 1, ArrowLeft: -1 }[e.key]
    if (!step) return
    const all = [...(box.current?.querySelectorAll<HTMLElement>('[data-emoji]') ?? [])]
    const at = all.indexOf(document.activeElement as HTMLElement)
    // In the search box, left and right move the caret.
    if (at < 0 && e.key !== 'ArrowDown') return
    e.preventDefault()
    if (at >= 0 && at + step < 0) box.current?.querySelector('input')?.focus()
    else all[at < 0 ? 0 : Math.min(at + step, all.length - 1)]?.focus()
  }

  let body: ReactNode
  if (failed) body = <p className="p-3 text-mini text-fg-tertiary">The emoji didn’t load. Close this and try again.</p>
  else if (!data) body = <p className="p-3 text-mini text-fg-tertiary">Loading…</p>
  else if (found)
    body = found.length ? (
      <Grid title="Results" items={found} onPick={pick} />
    ) : (
      <p className="p-3 text-mini text-fg-tertiary">No emoji matches this.</p>
    )
  else {
    const all = new Map(data.EMOJI_GROUPS.flatMap((g) => g.emojis).map((e) => [e.emoji, e]))
    const lately = recent.flatMap((e) => all.get(e) ?? [])
    body = (
      <>
        {lately.length > 0 && <Grid title="Recent" items={lately} onPick={pick} />}
        {data.EMOJI_GROUPS.map((g) => (
          <Grid key={g.name} title={g.name} items={g.emojis} onPick={pick} />
        ))}
      </>
    )
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the arrows move between the buttons inside
    <div ref={box} onKeyDown={onKeyDown} className="flex w-full flex-col" data-testid="emoji-picker">
      <Input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search emoji"
        aria-label="Search emoji"
        className="h-8 text-mini"
      />
      <div className="mt-1 h-64 overflow-y-auto">{body}</div>
    </div>
  )
}

/** The picker in a popover; `children` is the button that opens it. Focus goes to `returnTo` when it closes. */
export function EmojiPicker({
  children,
  onPick,
  align = 'start',
  returnTo,
}: {
  children: ReactNode
  onPick(emoji: string): void
  align?: 'start' | 'end'
  returnTo?: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align={align}
        className="w-[312px] max-w-[calc(100vw-1rem)] p-2"
        onCloseAutoFocus={(e) => {
          if (!returnTo) return
          e.preventDefault()
          returnTo()
        }}
      >
        <EmojiPanel
          onPick={(emoji) => {
            onPick(emoji)
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
