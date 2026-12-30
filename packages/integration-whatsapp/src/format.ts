/**
 * Text for WhatsApp. Models write Markdown; WhatsApp has its own few marks (`*bold*`, `_italic_`, `~struck~`,
 * code, lists and quotes) and no links with other text, headings or tables, so the common Markdown is turned into those.
 */

/** WhatsApp's limit for a message's text, in characters. */
export const WHATSAPP_MAX_TEXT = 4096
/** Longest piece of Markdown sent as one message: room for what it turns into. */
const CHUNK_CHARS = 3800

/** Markdown (as models write it) to WhatsApp's marks. */
export function markdownToWhatsApp(md: string): string {
  const kept: string[] = []
  const keep = (s: string) => `\uE000${kept.push(s) - 1}\uE000`
  let s = md.replace(/\uE000/g, '')
  // Code first: nothing inside it is markup. WhatsApp shows no language.
  s = s.replace(/```[\w+-]*[ \t]*\n?([\s\S]*?)```/g, (_, code: string) => keep(`\`\`\`${code.replace(/\n$/, '')}\`\`\``))
  s = s.replace(/`([^`\n]+)`/g, (whole) => keep(whole))
  s = s.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, (_, text: string, url: string) =>
    text === url || text === url.replace(/^mailto:/, '') ? keep(text) : `${text} (${keep(url.replace(/^mailto:/, ''))})`,
  )
  // Bare addresses keep their underscores.
  s = s.replace(/https?:\/\/[^\s)]+/g, (url) => keep(url))
  const bold = (text: string) => keep('*') + text + keep('*')
  return s
    .split('\n')
    .map((line) => {
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading) return bold(heading[1]!.replace(/\*\*|__/g, ''))
      return line.replace(/^(\s*)[*+]\s+/, '$1- ')
    })
    .join('\n')
    .replace(/(?<![\w*])\*\*(?=\S)(.*?\S)\*\*(?!\*)/g, (_, t: string) => bold(t))
    .replace(/(?<!\w)__(?=\S)(.*?\S)__(?!\w)/g, (_, t: string) => bold(t))
    .replace(/~~(?=\S)(.*?\S)~~/g, '~$1~')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1_$2_')
    .replace(/\uE000(\d+)\uE000/g, (_, i: string) => kept[Number(i)]!)
    .replace(/\uE000(\d+)\uE000/g, (_, i: string) => kept[Number(i)]!)
}

/** Splits Markdown into pieces of at most `max` characters, at line breaks where it can; a cut code block is closed and opened again. */
export function splitMessage(text: string, max = CHUNK_CHARS): string[] {
  if (text.length <= max) return [text]
  const pieces: string[] = []
  let current = ''
  let fenced = false
  const push = () => {
    if (current.trim()) pieces.push(fenced ? `${current}\n\`\`\`` : current)
    current = fenced ? '```' : ''
  }
  for (const raw of text.split('\n')) {
    let line = raw
    const room = max - 8
    if (current.length + line.length + 1 > room) push()
    while (line.length > room) {
      current = current ? `${current}\n${line.slice(0, room - 4)}` : line.slice(0, room - 4)
      line = line.slice(room - 4)
      push()
    }
    current = current ? `${current}\n${line}` : line
    if (/^\s*```/.test(raw)) fenced = !fenced
  }
  if (current.trim() && current !== '```') pieces.push(current)
  return pieces
}
