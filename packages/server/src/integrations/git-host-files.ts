import { DeniedError, errorMessage, isMpError, type Json, type Logger } from '@mp/core'
import { employeePath, type FilesService } from '@mp/files'
import { COMMENT_FILES_MAX as GITHUB_FILES_MAX, commentWithLinks, type GithubIntegration } from '@mp/integration-github'
import {
  COMMENT_FILES_MAX,
  commentWithFiles,
  GITLAB_UPLOAD_MAX_BYTES,
  type GitlabIntegration,
  uploadToProject,
} from '@mp/integration-gitlab'
import { filesLink } from '@mp/stdlib'
import type { ToolHandler, ToolResult } from '@mp/tools'
import type { IntegrationInstance } from './instances.ts'
import { readFileToShare } from './slack-files.ts'

/**
 * Files on merge requests (docs/spec.md "Capturing a UI change"), done by the server because they read the employee's
 * files, which the MCP servers don't have:
 *
 * - `mcp.gitlab.upload_file` and `mcp.gitlab.comment_with_files`: the files are uploaded to the project
 *   (POST /projects/:id/uploads) and the comment shows them inline.
 * - `mcp.github.comment_with_files`: GitHub has no API for attaching files to a comment, so the comment links each file
 *   on the harness's Files page (absolute with `PUBLIC_URL`); reviewers open them signed in, with access to them.
 *
 * Only the employee's **own** files: a path under `/shared` (someone else's file, shared with it) is refused, so an
 * employee can't post another's files to a code host. Only comments: nothing is merged, approved or pushed.
 */

interface Deps {
  instanceFor(employeeId: string): Promise<IntegrationInstance>
  files: FilesService
  logger: Logger
}

/** A linked file at most (it is read to check it is there and the employee's own). */
const LINKED_MAX_BYTES = 100 * 1024 * 1024

const optStr = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const errorOut = (err: unknown): ToolResult => ({
  output: { error: isMpError(err) ? err.code : 'error', message: errorMessage(err) },
  isError: true,
})
const missing = (what: string): ToolResult => ({ output: { error: what }, isError: true })

/** The employee's own file, at most `maxBytes`: `DeniedError` for a shared one. */
export async function readOwnFile(files: FilesService, employeeId: string, rawPath: string, maxBytes: number) {
  const path = employeePath(rawPath)
  if (path === '/shared' || path.startsWith('/shared/'))
    throw new DeniedError(`${rawPath} is someone else's file shared with you: only your own files can be posted`)
  return readFileToShare(files, employeeId, path, maxBytes)
}

/** The list of paths a call names: 1 to `max`, each a string. */
function pathsOf(v: unknown, max: number): string[] | string {
  if (!Array.isArray(v) || !v.length)
    return 'files is required: the paths of the screenshots or video, e.g. ["/captures/…/step-03-after.png"]'
  if (v.length > max) return `at most ${max} files in one comment`
  const out = v.map(optStr)
  if (out.some((p) => !p)) return 'each of files must be a path'
  return out as string[]
}

const kindOf = (mime?: string): 'image' | 'video' | 'file' =>
  mime?.startsWith('image/') ? 'image' : mime?.startsWith('video/') ? 'video' : 'file'

/** `mcp.gitlab.upload_file`: one of the employee's own files to a project, for Markdown it writes. */
export function gitlabUploadFileHandler(deps: Deps): ToolHandler {
  return async (args, ctx) => {
    const a = (args ?? {}) as Record<string, unknown>
    const path = optStr(a.path)
    const project = typeof a.project === 'number' ? a.project : optStr(a.project)
    if (!path) return missing('path is required, e.g. /captures/2026-12-09-login/demo.webm')
    if (project === undefined) return missing('project is required: its id or full path')
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken) return missing("GitLab isn't set up for this employee: set its GITLAB_TOKEN secret")
    try {
      const file = await readOwnFile(deps.files, ctx.employeeId, path, GITLAB_UPLOAD_MAX_BYTES)
      const up = await uploadToProject((instance.integration as GitlabIntegration).client, project, {
        name: file.name,
        bytes: file.bytes,
        ...(file.mime ? { mime: file.mime } : {}),
      })
      return { output: { ...up, path: file.path, note: 'Put markdown where it should show (a comment, a description).' } as Json }
    } catch (err) {
      deps.logger.warn('gitlab upload_file failed', { path, err: errorMessage(err) })
      return errorOut(err)
    }
  }
}

/** `mcp.gitlab.comment_with_files`: uploads the employee's own files and posts one comment showing them. */
export function gitlabCommentWithFilesHandler(deps: Deps): ToolHandler {
  return async (args, ctx) => {
    const a = (args ?? {}) as Record<string, unknown>
    const project = typeof a.project === 'number' ? a.project : optStr(a.project)
    const iid = a.iid
    const body = optStr(a.body)
    if (project === undefined) return missing('project is required: its id or full path')
    if (!Number.isInteger(iid) || (iid as number) < 1)
      return missing('iid is required: the merge request number, e.g. 12 for !12')
    if (!body) return missing('body is required: what the files show')
    const paths = pathsOf(a.files, COMMENT_FILES_MAX)
    if (typeof paths === 'string') return missing(paths)
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken) return missing("GitLab isn't set up for this employee: set its GITLAB_TOKEN secret")
    try {
      // Every file is read (and checked) before anything is uploaded.
      const files: Awaited<ReturnType<typeof readOwnFile>>[] = []
      for (const p of paths) files.push(await readOwnFile(deps.files, ctx.employeeId, p, GITLAB_UPLOAD_MAX_BYTES))
      const r = await commentWithFiles((instance.integration as GitlabIntegration).client, {
        project,
        iid: iid as number,
        body,
        files: files.map((f) => ({ name: f.name, bytes: f.bytes, ...(f.mime ? { mime: f.mime } : {}) })),
        ...(a.on === 'issue' ? { on: 'issue' as const } : {}),
      })
      return {
        output: {
          noteId: r.note.id,
          files: r.uploads.map((u, i) => ({
            path: files[i]!.path,
            markdown: u.markdown,
            ...(u.fullUrl ? { url: u.fullUrl } : {}),
          })),
        } as Json,
      }
    } catch (err) {
      deps.logger.warn('gitlab comment_with_files failed', { err: errorMessage(err) })
      return errorOut(err)
    }
  }
}

/**
 * `mcp.github.comment_with_files`: one comment linking the employee's own files on the harness's Files page. GitHub
 * has no API for attachments, so nothing is uploaded; the comment says where the files are.
 */
export function githubCommentWithFilesHandler(deps: Deps & { publicUrl?: string }): ToolHandler {
  return async (args, ctx) => {
    const a = (args ?? {}) as Record<string, unknown>
    const repo = optStr(a.repo)
    const number = a.number
    const body = optStr(a.body)
    if (!repo) return missing('repo is required: "owner/name"')
    if (!Number.isInteger(number) || (number as number) < 1) return missing('number is required: the pull request number')
    if (!body) return missing('body is required: what the files show')
    const paths = pathsOf(a.files, GITHUB_FILES_MAX)
    if (typeof paths === 'string') return missing(paths)
    if (!deps.publicUrl)
      return missing("this harness has no public address (PUBLIC_URL), so a comment can't link files: attach them elsewhere")
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken) return missing("GitHub isn't set up for this employee: set its GITHUB_TOKEN secret")
    try {
      const linked: { name: string; url: string; kind: ReturnType<typeof kindOf>; bytes: number }[] = []
      for (const p of paths) {
        const f = await readOwnFile(deps.files, ctx.employeeId, p, LINKED_MAX_BYTES)
        linked.push({
          name: f.name,
          url: filesLink(ctx.employeeId, f.path, false, deps.publicUrl),
          kind: kindOf(f.mime),
          bytes: f.bytes.length,
        })
      }
      const c = await commentWithLinks((instance.integration as GithubIntegration).client, {
        repo,
        number: number as number,
        body,
        files: linked,
        where: new URL(deps.publicUrl).host,
      })
      return {
        output: {
          commentId: c.id,
          ...(c.url ? { url: c.url } : {}),
          files: linked.map((l) => ({ name: l.name, url: l.url })),
          note: 'The comment links the files in the harness: reviewers open them signed in, with access to them (fs.share them with the reviewers).',
        } as Json,
      }
    } catch (err) {
      deps.logger.warn('github comment_with_files failed', { err: errorMessage(err) })
      return errorOut(err)
    }
  }
}
