import { LimitError, ValidationError } from '@mp/core'
import { type GitlabClient, projectRef } from './client.ts'

/** The largest file uploaded to a project (GitLab's own default limit is higher: 100 MB). */
export const GITLAB_UPLOAD_MAX_BYTES = 25 * 1024 * 1024
/** Files one comment may carry. */
export const COMMENT_FILES_MAX = 10

export interface UploadInput {
  /** The file's name as it shows (`step-03-after.png`, `demo.webm`). */
  name: string
  bytes: Uint8Array
  mime?: string
}

/** A file uploaded to a project: the Markdown that shows it in a comment (images and videos inline), and its URLs. */
export interface GitlabUpload {
  name: string
  /** `![name](/uploads/…)` for images and videos, `[name](/uploads/…)` for the rest. */
  markdown: string
  /** Relative to the project (`/uploads/<secret>/<name>`): what the Markdown links. */
  url: string
  /** The absolute link, when GitLab gave one (`full_path` on the instance). */
  fullUrl?: string
  bytes: number
}

/** A file name safe as an upload's: letters, digits, `.`, `_` and `-`, at most 100 characters. */
const safeName = (name: string) =>
  name
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(-100) || 'file'

/**
 * Uploads a file to a project (POST /projects/:id/uploads, docs.gitlab.com/api/project_markdown_uploads), for a
 * comment to show. An upload is not a commit: nothing in the repository changes.
 */
export async function uploadToProject(client: GitlabClient, project: string | number, file: UploadInput): Promise<GitlabUpload> {
  if (!file.bytes.length) throw new ValidationError(`${file.name} is empty`)
  if (file.bytes.length > GITLAB_UPLOAD_MAX_BYTES)
    throw new LimitError(`${file.name} is ${file.bytes.length} bytes; the limit is ${GITLAB_UPLOAD_MAX_BYTES}`)
  const name = safeName(file.name)
  const form = new FormData()
  form.append('file', new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.mime ?? 'application/octet-stream' }), name)
  const { data } = await client.request<Record<string, unknown>>('POST', `/projects/${projectRef(project)}/uploads`, { form })
  const url = typeof data?.url === 'string' ? data.url : ''
  const markdown = typeof data?.markdown === 'string' ? data.markdown : url ? `[${name}](${url})` : ''
  if (!markdown) throw new ValidationError(`GitLab did not say where ${name} went`)
  const base = client.apiUrl.replace(/\/api\/v4$/, '')
  return {
    name,
    markdown,
    url,
    ...(typeof data?.full_path === 'string' ? { fullUrl: `${base}${data.full_path}` } : {}),
    bytes: file.bytes.length,
  }
}

/**
 * Uploads files to a project and posts one comment on a merge request (or an issue) with `body` and the files after
 * it: images and videos show inline. Only a comment: nothing is merged, approved or pushed. At most
 * `COMMENT_FILES_MAX` files.
 */
export async function commentWithFiles(
  client: GitlabClient,
  input: { project: string | number; iid: number; body: string; files: UploadInput[]; on?: 'merge_request' | 'issue' },
): Promise<{ note: { id: number; body: string }; uploads: GitlabUpload[] }> {
  if (!input.files.length) throw new ValidationError('files is empty: give the paths of the screenshots or video to attach')
  if (input.files.length > COMMENT_FILES_MAX) throw new LimitError(`at most ${COMMENT_FILES_MAX} files in one comment`)
  const uploads: GitlabUpload[] = []
  for (const f of input.files) uploads.push(await uploadToProject(client, input.project, f))
  const body = `${input.body.trim()}\n\n${uploads.map((u) => u.markdown).join('\n\n')}\n`
  const kind = input.on === 'issue' ? 'issues' : 'merge_requests'
  const n = await client.post(`/projects/${projectRef(input.project)}/${kind}/${input.iid}/notes`, { body })
  return { note: { id: Number(n?.id), body: String(n?.body ?? body) }, uploads }
}
