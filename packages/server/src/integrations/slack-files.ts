import { errorMessage, isMpError, type Json, LimitError, type Logger } from '@mp/core'
import { basename, decodeContent, employeePath, encodeContent, type FilesService, sniffFile } from '@mp/files'
import {
  SLACK_FILE_MAX_BYTES,
  SLACK_UPLOAD_MAX_BYTES,
  type SlackIntegration,
  slackErrorCode,
  slackErrorHint,
  slackErrorMessages,
} from '@mp/integration-slack'
import type { ToolHandler, ToolResult } from '@mp/tools'
import type { IntegrationInstance } from './instances.ts'

/** Text files up to this size come back inline too. */
export const SLACK_TEXT_INLINE_MAX_BYTES = 64 * 1024
/** Longest inline text, in characters. */
const TEXT_INLINE_MAX_CHARS = 16_000

/** A file name safe as one path segment: letters, digits, `.`, `_` and `-`, at most 100 characters. */
export function safeFileName(name: string): string {
  const clean = name
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(-100)
  return clean || 'file'
}

/** Where a Slack file is saved in the employee's files. */
export const slackFilePath = (id: string, name: string) => `/slack/${id}-${safeFileName(name)}`

/**
 * `mcp.slack.get_file`, done by the server: the Slack integration downloads the file (Slack's
 * hosts only, at most 25 MB) and it's written into the calling employee's own files, so the bytes
 * never pass through the model. The model gets `{ path, name, mime, size }`, and the text of a
 * small text file.
 */
export function slackGetFileHandler(deps: {
  instanceFor(employeeId: string): Promise<IntegrationInstance>
  files: FilesService
  logger: Logger
}): ToolHandler {
  return async (args, ctx): Promise<ToolResult> => {
    const fileId = typeof args?.file_id === 'string' ? args.file_id.trim() : ''
    if (!fileId) return { output: { error: 'file_id is required, e.g. F0123ABCD' }, isError: true }
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken)
      return { output: { error: "Slack isn't set up for this employee: set the SLACK_BOT_TOKEN secret" }, isError: true }
    const slack = instance.integration as SlackIntegration
    try {
      const file = await slack.downloadFile(fileId, { maxBytes: SLACK_FILE_MAX_BYTES, signal: ctx.signal })
      return { output: await saveDownloadedFile(deps.files, ctx, slackFilePath(file.id, file.name), file.name, file.bytes) }
    } catch (err) {
      deps.logger.warn('slack get_file failed', { fileId, err: errorMessage(err) })
      return {
        output: { error: isMpError(err) ? err.code : 'error', message: errorMessage(err) },
        isError: true,
      }
    }
  }
}

/**
 * Writes a file downloaded from a chat into the employee's files at `path`, with its sniffed type. What the
 * model gets: `{ path, name, mime, size }`, how to view an image, and the text of a small text file.
 */
export async function saveDownloadedFile(
  files: FilesService,
  ctx: { employeeId: string; sessionId: string },
  path: string,
  name: string,
  bytes: Uint8Array,
): Promise<Record<string, Json>> {
  const info = sniffFile(bytes, name)
  const { content, encoding } = encodeContent(bytes)
  await files.write(ctx.employeeId, path, content, { encoding, mime: info.mime, actor: { type: 'session', id: ctx.sessionId } })
  const out: Record<string, Json> = { path, name, mime: info.mime, size: bytes.byteLength }
  if (info.kind === 'image') out.view = `image.view { path: "${path}" }`
  if (info.text && bytes.byteLength <= SLACK_TEXT_INLINE_MAX_BYTES) {
    const text = new TextDecoder().decode(bytes)
    out.text = text.length > TEXT_INLINE_MAX_CHARS ? text.slice(0, TEXT_INLINE_MAX_CHARS) : text
    if (text.length > TEXT_INLINE_MAX_CHARS) out.truncated = true
  }
  return out
}

/**
 * Reads a file the employee shares into a chat: its own, or shared with it for reading (the same paths and
 * grants as chat attachments, through `FilesService.read`), refused when it's larger than `maxBytes`.
 */
export async function readFileToShare(
  files: FilesService,
  employeeId: string,
  rawPath: string,
  maxBytes: number,
): Promise<{ path: string; name: string; mime?: string; bytes: Uint8Array }> {
  const listed = async (p: string) => (await files.list(employeeId, p).catch(() => [])).find((e) => e.path === p)
  let path = employeePath(rawPath)
  // An environment mounts the employee's files at /files: live, a model wrote /files/x there and asked for
  // /files/x here, where it's /x. The literal path wins when it exists.
  if (path.startsWith(`${ENV_FILES_MOUNT}/`) && !(await listed(path)) && (await listed(path.slice(ENV_FILES_MOUNT.length))))
    path = path.slice(ENV_FILES_MOUNT.length)
  // The size first, so a huge file isn't read only to be refused (listing checks the read grant too).
  const entry = await listed(path)
  if (entry?.size !== undefined && entry.size > maxBytes)
    throw new LimitError(`${path} is ${entry.size} bytes; the limit is ${maxBytes}`)
  // Missing files and directories fail here (NotFoundError, ValidationError), as for attachments.
  const file = await files.read(employeeId, path)
  const bytes = decodeContent(file.content, file.encoding)
  const mime = sniffFile(bytes, basename(file.path)).mime
  return { path: file.path, name: basename(file.path), ...(mime ? { mime } : {}), bytes }
}

const optStr = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** Where an environment mounts the employee's files (`env.up`). */
const ENV_FILES_MOUNT = '/files'

/**
 * `mcp.slack.upload_file`, done by the server: the file is read from the calling employee's files
 * (its own, or shared with it for reading: the same paths and grants as chat attachments, through
 * `FilesService.read`), and the Slack integration uploads it (external upload flow, Slack's hosts
 * only, at most 25 MB), so the bytes never pass through the model. The model gets
 * `{ fileId, channel, thread_ts?, permalink? }`.
 */
export function slackUploadFileHandler(deps: {
  instanceFor(employeeId: string): Promise<IntegrationInstance>
  files: FilesService
  logger: Logger
}): ToolHandler {
  return async (args, ctx): Promise<ToolResult> => {
    const a = (args ?? {}) as Record<string, unknown>
    const rawPath = optStr(a.path)
    const channel = optStr(a.channel)
    if (!rawPath) return { output: { error: 'path is required, e.g. /report/revenue.png' }, isError: true }
    if (!channel) return { output: { error: 'channel is required, e.g. C0123ABCD' }, isError: true }
    const instance = await deps.instanceFor(ctx.employeeId)
    if (!instance.hasToken)
      return { output: { error: "Slack isn't set up for this employee: set the SLACK_BOT_TOKEN secret" }, isError: true }
    const slack = instance.integration as SlackIntegration
    try {
      const file = await readFileToShare(deps.files, ctx.employeeId, rawPath, SLACK_UPLOAD_MAX_BYTES)
      const bytes = file.bytes
      const thread = optStr(a.thread_ts)
      const title = optStr(a.title)
      const comment = optStr(a.comment)
      const r = await slack.uploadFile(
        {
          bytes,
          filename: file.name,
          channel,
          ...(thread ? { thread_ts: thread } : {}),
          ...(title ? { title } : {}),
          ...(comment ? { comment } : {}),
        },
        { maxBytes: SLACK_UPLOAD_MAX_BYTES, signal: ctx.signal },
      )
      return { output: { ...r } }
    } catch (err) {
      deps.logger.warn('slack upload_file failed', { path: rawPath, channel, err: errorMessage(err) })
      const code = slackErrorCode(err)
      const hint = slackErrorHint(code)
      const messages = slackErrorMessages(err)
      return {
        output: {
          error: code ?? (isMpError(err) ? err.code : 'error'),
          message: errorMessage(err),
          ...(hint ? { hint } : {}),
          ...(messages ? { slack_messages: messages } : {}),
        },
        isError: true,
      }
    }
  }
}
