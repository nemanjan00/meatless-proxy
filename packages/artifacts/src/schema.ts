import type { QueryBinding } from './live.ts'
import type { ArtifactCapabilities, ArtifactKind } from '@mp/api'
import type { KindSchema } from '@mp/core'
import type { Ref, StoredRecord } from '@mp/store'

export type { ArtifactCapabilities, ArtifactKind } from '@mp/api'

/**
 * What an artifact is: a type the harness supplies a page for (`data`, `doc`, `sheet`, `slides`, `form`: the employee
 * gives data), an HTML page (served as is, in a sandbox), a Markdown document (rendered like a doc), or a file (a CSV
 * shown as a sheet, an image, anything else as a download page).
 */
export const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'html',
  'markdown',
  'file',
  'data',
  'doc',
  'sheet',
  'slides',
  'form',
  'whiteboard',
]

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
 * A link that opens without signing in (anyone with it views the artifact). Only when the deployment allows public
 * links; whoever may share the artifact makes it (`approvedAt`), unless the deployment wants an admin's approval of
 * each (`requestedAt` until then). `token` is the secret in the public URL (192 random bits); revoking clears it, so
 * old links stop working. `views` counts the page's loads.
 */
export interface ArtifactPublic {
  requestedAt?: string
  requestedBy?: Ref
  approvedAt?: string
  approvedBy?: string
  token?: string
  views?: number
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
  /** What its page may do at run time (the current version's declaration). */
  capabilities?: ArtifactCapabilities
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
  /** What the page may do at run time, as declared when this version was published. */
  capabilities?: ArtifactCapabilities
  /** The queries behind `capabilities.query`, in full: never sent to a page or through the API. */
  queries?: Record<string, QueryBinding>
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
    { name: 'capabilities', type: 'json', description: 'What the page may do at run time: { db?, viewer?, files?, ask? }' },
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
    { name: 'capabilities', type: 'json' },
    { name: 'queries', type: 'json', description: 'Its live queries, copied from the saved ones when it was published.' },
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
export const ARTIFACT_RECORD_KINDS = [
  'artifact',
  'artifact_version',
  'artifact_sharing',
  'artifact_doc',
  'artifact_upload',
  'artifact_ask',
] as const
