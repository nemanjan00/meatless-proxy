/**
 * Syntax highlighting with Shiki, loaded on first use (its grammars are separate chunks, fetched per
 * language). Tokens carry both themes' colours as `--shiki-light` / `--shiki-dark`, and the stylesheet
 * picks one by the `.dark` class (`.code-view` in globals.css), so switching themes needs no re-highlight.
 * GitHub's default light and dark themes are the closest to the stylebook's calm greys.
 */

/** One coloured run of text in a line. */
export interface Token {
  content: string
  /** CSS custom properties: `--shiki-light`, `--shiki-dark` (and font styles). */
  style?: Record<string, string>
}

const THEMES = { light: 'github-light-default', dark: 'github-dark-default' } as const

/** Highlighting more than this many characters is skipped (shown plain): it would block the page. */
export const HIGHLIGHT_MAX_CHARS = 300_000

type Shiki = {
  h: Awaited<ReturnType<typeof import('shiki')['createHighlighter']>>
  /** Language ids and their aliases (`ts`, `py`, `yml`). */
  langs: Set<string>
}

let shiki: Promise<Shiki> | null = null

function load(): Promise<Shiki> {
  shiki ??= (async () => {
    const [{ createHighlighter, bundledLanguages, bundledLanguagesAlias }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki'),
      import('shiki/engine/javascript'),
    ])
    const h = await createHighlighter({
      themes: [THEMES.light, THEMES.dark],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
    return { h, langs: new Set([...Object.keys(bundledLanguages), ...Object.keys(bundledLanguagesAlias)]) }
  })()
  shiki.catch(() => {
    shiki = null
  })
  return shiki
}

/** Lines of tokens for `code` in `lang`, or null for plain text (an unknown language, too big, or Shiki failed). */
export async function highlight(code: string, lang: string): Promise<Token[][] | null> {
  if (!lang || lang === 'text' || lang === 'log' || code.length > HIGHLIGHT_MAX_CHARS) return null
  try {
    const s = await load()
    if (!s.langs.has(lang)) return null
    const id = lang as Extract<Parameters<typeof s.h.loadLanguage>[0], string>
    if (!s.h.getLoadedLanguages().includes(id)) await s.h.loadLanguage(id)
    const { tokens } = s.h.codeToTokens(code, { lang: id, themes: THEMES, defaultColor: false })
    return tokens.map((line) =>
      line.map((t) => ({ content: t.content, ...(t.htmlStyle ? { style: t.htmlStyle as Record<string, string> } : {}) })),
    )
  } catch {
    return null
  }
}
