import keywords from 'emojilib/dist/emoji-en-US.json'
import groups from 'unicode-emoji-json/data-by-group.json'

/** Every emoji by group, for the picker. Loaded when a picker first opens (about 90 KB compressed). */

export interface PickerEmoji {
  emoji: string
  name: string
  /** Its name and other words for it, lowercase. */
  words: string[]
}

export interface PickerGroup {
  name: string
  emojis: PickerEmoji[]
}

const more = keywords as Record<string, string[]>

export const EMOJI_GROUPS: PickerGroup[] = (groups as { name: string; emojis: { emoji: string; name: string }[] }[]).map((g) => ({
  name: g.name,
  emojis: g.emojis.map((e) => ({
    emoji: e.emoji,
    name: e.name,
    words: [...new Set([e.name, ...(more[e.emoji] ?? [])].flatMap((w) => w.toLowerCase().split(/[\s_]+/)))],
  })),
}))

/** Emoji whose words start with every word of `query`, those with it in their name first. */
export function searchEmoji(query: string, limit = 90): PickerEmoji[] {
  const asked = query
    .toLowerCase()
    .replace(/:/g, ' ')
    .split(/[\s_]+/)
    .filter(Boolean)
  if (!asked.length) return []
  const hits: { e: PickerEmoji; score: number }[] = []
  for (const g of EMOJI_GROUPS)
    for (const e of g.emojis) {
      if (!asked.every((w) => e.words.some((x) => x.startsWith(w)))) continue
      const name = e.name.toLowerCase().split(/\s+/)
      const inName = asked.filter((w) => name.some((x) => x.startsWith(w))).length
      const exact = asked.filter((w) => e.words.includes(w)).length
      hits.push({ e, score: inName * 2 + exact })
    }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((h) => h.e)
}
