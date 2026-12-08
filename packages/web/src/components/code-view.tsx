import { useEffect, useMemo, useState } from 'react'
import { highlight, type Token } from '@/lib/highlight.ts'
import { cn } from '@/lib/utils.ts'

/** A fenced code block in rendered markdown, highlighted once its grammar has loaded (no line numbers). */
export function HighlightedBlock({ text, lang }: { text: string; lang: string }) {
  const [lines, setLines] = useState<Token[][] | null>(null)
  useEffect(() => {
    let live = true
    setLines(null)
    void highlight(text, lang).then((l) => {
      if (live) setLines(l)
    })
    return () => {
      live = false
    }
  }, [text, lang])
  return (
    <pre className="code-view" data-lang={lang}>
      <code>
        {lines
          ? lines.map((line, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              <span key={i}>
                {line.map((t, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
                  <span key={j} style={t.style}>
                    {t.content}
                  </span>
                ))}
                {i < lines.length - 1 ? '\n' : ''}
              </span>
            ))
          : text}
      </code>
    </pre>
  )
}

/**
 * Source text with line numbers, highlighted by Shiki once its grammar has loaded (plain until then, and
 * for text it doesn't know). `wrap` soft-wraps long lines; without it the block scrolls sideways and the
 * line numbers stay put.
 */
export function CodeView({
  text,
  lang,
  wrap = false,
  className,
  label = 'File content',
}: {
  text: string
  /** A Shiki language id, or `text`. */
  lang: string
  wrap?: boolean
  className?: string
  label?: string
}) {
  const [tokens, setTokens] = useState<{ for: string; lines: Token[][] } | null>(null)
  const key = `${lang}\u0000${text}`
  useEffect(() => {
    let live = true
    void highlight(text, lang).then((lines) => {
      if (live && lines) setTokens({ for: key, lines })
    })
    return () => {
      live = false
    }
  }, [text, lang, key])
  const plain = useMemo(() => {
    const l = text.split('\n')
    // A final newline doesn't start another (empty) line.
    if (l.length > 1 && l[l.length - 1] === '') l.pop()
    return l
  }, [text])
  const lines = tokens?.for === key ? tokens.lines : null
  const count = lines ? Math.max(lines.length, plain.length) : plain.length
  const digits = String(count).length
  return (
    <section
      aria-label={label}
      tabIndex={-1}
      data-testid="code-view"
      data-highlighted={lines ? 'true' : 'false'}
      data-wrap={wrap ? 'true' : 'false'}
      className={cn('code-view overflow-auto rounded-xl border bg-level-1 py-2 font-mono text-micro leading-5', className)}
    >
      <div className={cn('min-w-full', wrap ? 'w-full' : 'w-max')}>
        {plain.map((raw, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
          <div key={i} className="group flex hover:bg-secondary/60">
            <span
              aria-hidden
              className="sticky left-0 shrink-0 select-none bg-level-1 pr-4 pl-3 text-right text-fg-quaternary group-hover:text-fg-tertiary"
              style={{ width: `calc(${digits}ch + 1.75rem)` }}
              data-line-number={i + 1}
            >
              {i + 1}
            </span>
            <span className={cn('min-w-0 flex-1 pr-4', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
              {lines?.[i]
                ? lines[i]!.map((t, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
                    <span key={j} style={t.style}>
                      {t.content}
                    </span>
                  ))
                : raw || '​'}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}
