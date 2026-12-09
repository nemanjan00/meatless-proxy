import { LimitError, ValidationError } from '@mp/core'
import { type GithubClient, repoRef } from './client.ts'

/** Files one comment may link. */
export const COMMENT_FILES_MAX = 10

/** A file the comment links to, where it lives (the harness's Files page). */
export interface LinkedFile {
  name: string
  url: string
  /** `image`, `video` or `file`, for the list's wording. */
  kind: 'image' | 'video' | 'file'
  bytes: number
}

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
const md = (s: string) => s.replace(/[[\]()\\`*_<>|]/g, (c) => `\\${c}`)

/**
 * The comment's Markdown: `body`, then a list of links to the files, and a line saying where they are. GitHub has no
 * API for attaching files to a comment (drag-and-drop uploads are browser-only), so the files stay in the harness and
 * the comment links to them; reviewers open them signed in to it, with access to those files.
 */
export function linkedFilesMarkdown(body: string, files: LinkedFile[], where = 'the harness'): string {
  const items = files.map((f) => `- [${md(f.name)}](${f.url}) (${f.kind === 'file' ? '' : `${f.kind}, `}${size(f.bytes)})`)
  return `${body.trim()}\n\n${items.join('\n')}\n\n<sub>The files are in ${md(where)}: GitHub can't take attachments from its API, so these are links (sign in to open them).</sub>\n`
}

/**
 * Posts one comment on a pull request or issue (they share numbers) with `body` and links to files. Only a comment:
 * nothing is merged, approved, pushed or committed. At most `COMMENT_FILES_MAX` files.
 */
export async function commentWithLinks(
  client: GithubClient,
  input: { repo: string; number: number; body: string; files: LinkedFile[]; where?: string },
): Promise<{ id: number; url?: string; body: string }> {
  if (!input.files.length) throw new ValidationError('files is empty: give the paths of the screenshots or video to link')
  if (input.files.length > COMMENT_FILES_MAX) throw new LimitError(`at most ${COMMENT_FILES_MAX} files in one comment`)
  const body = linkedFilesMarkdown(input.body, input.files, input.where)
  const c = await client.post(`/repos/${repoRef(input.repo)}/issues/${input.number}/comments`, { body })
  return { id: Number(c?.id), ...(typeof c?.html_url === 'string' ? { url: c.html_url } : {}), body }
}
