import type { KindSchema } from '@mp/core'
import type { Ref, StoredRecord } from '@mp/store'

/**
 * What an artifact is: an HTML page (served as is, in a sandbox), a Markdown document (rendered to a styled page), or
 * a file (a CSV shown as a table, an image, anything else as a download page).
 */
export type ArtifactKind = 'html' | 'markdown' | 'file'
export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['html', 'markdown', 'file']

/**
 * Who besides the requester and admins may open an artifact: people (contact ids), the members of harness chat
 * channels, and everyone signed in (`company`).
 */
export interface ArtifactSharing {
  contacts: string[]
  channels: string[]
  company: boolean
  /** Slack channels (ids `C…`, `G…`): their members now, checked when the artifact is opened. */
  slackChannels?: string[]
}

/**
 * A link that opens without signing in. Only when the deployment allows public links, and only once an admin
 * approved it for this artifact: anyone may ask (`requestedAt`), an admin decides. `token` is the secret in the
 * public URL; revoking clears it, so old links stop working.
 */
export interface ArtifactPublic {
  requestedAt?: string
  requestedBy?: Ref
  approvedAt?: string
  approvedBy?: string
  token?: string
}

/** One file of a version, relative to the version's root (`index.html`, `img/chart.png`). */
export interface ArtifactFile {
  path: string
  size: number
  /** The type it is served with (by its extension, images by their bytes). */
  mime: string
  sha256: string
}

export interface ArtifactData extends Record<string, unknown> {
  title: string
  description?: string
  kind: ArtifactKind
  /** The employee that published it: only it publishes new versions and shares it (people manage it in the UI). */
  ownerEmployeeId: string
  /** The session and run that published the first version. */
  sessionId?: string
  runId?: string
  /** The person the work was for: may always open it, and manage its sharing. */
  requesterId?: string
  /** The current version (1, 2, …). */
  version: number
  /** The current version's record id. */
  versionId: string
  /** The page the current version opens at. */
  entry: string
  /** Bytes and files of the current version. */
  size: number
  files: number
  sharing: ArtifactSharing
  public?: ArtifactPublic
  createdAt: string
  updatedAt: string
}
export type Artifact = StoredRecord<ArtifactData>

export interface ArtifactVersionData extends Record<string, unknown> {
  artifactId: string
  version: number
  kind: ArtifactKind
  title: string
  description?: string
  entry: string
  files: ArtifactFile[]
  size: number
  sessionId?: string
  runId?: string
  /** The tool call that published it: a retried call returns this version instead of making another. */
  callKey?: string
  /** Where its content came from, e.g. `/reports/q3/` in the employee's files. Information only. */
  source?: string
  createdAt: string
}
export type ArtifactVersion = StoredRecord<ArtifactVersionData>

/** A change to who may open an artifact, kept as its own record (the history in the share dialog). */
export type SharingAction =
  | 'share'
  | 'unshare'
  | 'company'
  | 'uncompany'
  | 'public_requested'
  | 'public_approved'
  | 'public_revoked'

export interface ArtifactSharingChangeData extends Record<string, unknown> {
  artifactId: string
  action: SharingAction
  /** A contact or a channel, for `share` and `unshare`. */
  target?: Ref
  by: Ref
  at: string
}
export type ArtifactSharingChange = StoredRecord<ArtifactSharingChangeData>

const refFields = [
  { name: 'kind', type: 'string' as const, required: true },
  { name: 'id', type: 'string' as const, required: true },
]

export const artifactSchema: KindSchema = {
  kind: 'artifact',
  prefix: 'art',
  description:
    "A page, report or file an employee published to be opened by link. Its versions' bytes are on the files volume; this is its metadata and sharing.",
  titleField: 'title',
  core: [
    { name: 'title', type: 'string', required: true },
    { name: 'description', type: 'text' },
    { name: 'kind', type: 'enum', values: [...ARTIFACT_KINDS], required: true },
    { name: 'ownerEmployeeId', type: 'ref', ref: 'employee', required: true },
    { name: 'sessionId', type: 'ref', ref: 'session' },
    { name: 'runId', type: 'ref', ref: 'run' },
    { name: 'requesterId', type: 'ref', ref: 'contact' },
    { name: 'version', type: 'number', required: true },
    { name: 'versionId', type: 'ref', ref: 'artifact_version', required: true },
    { name: 'entry', type: 'string', required: true },
    { name: 'size', type: 'number', required: true },
    { name: 'files', type: 'number', required: true },
    { name: 'sharing', type: 'json', required: true, description: '{ contacts, channels, company, slackChannels? }' },
    { name: 'public', type: 'json', description: '{ requestedAt, requestedBy, approvedAt, approvedBy, token }' },
    { name: 'createdAt', type: 'timestamp', required: true },
    { name: 'updatedAt', type: 'timestamp', required: true },
  ],
}

export const artifactVersionSchema: KindSchema = {
  kind: 'artifact_version',
  prefix: 'arv',
  description: 'One immutable version of an artifact: its files (on the files volume) and where it came from.',
  titleField: 'title',
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    { name: 'version', type: 'number', required: true },
    { name: 'kind', type: 'enum', values: [...ARTIFACT_KINDS], required: true },
    { name: 'title', type: 'string', required: true },
    { name: 'description', type: 'text' },
    { name: 'entry', type: 'string', required: true },
    { name: 'files', type: 'json', required: true, description: '[{ path, size, mime, sha256 }]' },
    { name: 'size', type: 'number', required: true },
    { name: 'sessionId', type: 'ref', ref: 'session' },
    { name: 'runId', type: 'ref', ref: 'run' },
    { name: 'callKey', type: 'string' },
    { name: 'source', type: 'string' },
    { name: 'createdAt', type: 'timestamp', required: true },
  ],
}

export const artifactSharingSchema: KindSchema = {
  kind: 'artifact_sharing',
  prefix: 'ash',
  description: 'A change to who may open an artifact: shared or unshared with a person or channel, the company, a public link.',
  core: [
    { name: 'artifactId', type: 'ref', ref: 'artifact', required: true },
    {
      name: 'action',
      type: 'enum',
      values: ['share', 'unshare', 'company', 'uncompany', 'public_requested', 'public_approved', 'public_revoked'],
      required: true,
    },
    { name: 'target', type: 'object', fields: refFields },
    { name: 'by', type: 'object', fields: refFields, required: true },
    { name: 'at', type: 'timestamp', required: true },
  ],
}

/** The record kinds of this package (all hidden from the generic records API: they have their own). */
export const ARTIFACT_RECORD_KINDS = ['artifact', 'artifact_version', 'artifact_sharing'] as const
