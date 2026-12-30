/**
 * Every first-party integration tool has an explicit effect class, and the tools that only read are `read`, so code
 * mode may call them without `allowWrites` (a read-only search treated as a write pushed the model to allowWrites).
 */
import { silentLogger, systemClock } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { createInstance, type IntegrationToolInfo } from '../src/integrations/instances.ts'
import { INTEGRATION_SPECS, integrationEffect } from '../src/integrations/specs.ts'

async function toolsOf(name: string): Promise<IntegrationToolInfo[]> {
  const instance = createInstance(INTEGRATION_SPECS[name]!, undefined, {}, { clock: systemClock, logger: silentLogger })
  try {
    return await instance.listTools()
  } finally {
    await instance.close()
  }
}

/** Tools that only look things up: they must be `read`. */
const KNOWN_READS: Record<string, string[]> = {
  slack: ['search', 'read_channel', 'read_thread', 'lookup_user', 'list_channels'],
  linear: ['search_issues', 'get_issue', 'list_teams', 'list_users', 'viewer'],
  gitlab: ['get_project', 'get_file', 'list_tree', 'list_merge_requests', 'pipeline_status', 'job_log', 'current_user'],
  github: ['get_repo', 'get_file', 'list_tree', 'list_pull_requests', 'checks_status', 'job_log', 'current_user'],
  telegram: ['get_chat', 'read_messages'],
  whatsapp: ['list_templates', 'read_messages'],
}

/** Tools that change things: never `read`. */
const KNOWN_WRITES: Record<string, string[]> = {
  slack: ['post_message', 'reply', 'ask', 'upload_file', 'react'],
  linear: ['create_issue', 'comment', 'update_issue'],
  gitlab: ['create_merge_request', 'comment_issue', 'update_merge_request', 'comment_with_files', 'upload_file'],
  github: ['create_pull_request', 'comment_issue', 'update_pull_request', 'comment_with_files'],
  telegram: ['send_message', 'reply', 'upload_file'],
  whatsapp: ['send_message', 'reply', 'send_template', 'upload_file'],
}

describe('integration tool effects', () => {
  it('covers every integration', () => {
    expect(Object.keys(INTEGRATION_SPECS).sort()).toEqual(Object.keys(KNOWN_READS).sort())
  })

  for (const name of Object.keys(INTEGRATION_SPECS)) {
    it(`${name}: every tool has an explicit effect, reads are read, writes are not`, async () => {
      const spec = INTEGRATION_SPECS[name]!
      const tools = await toolsOf(name)
      expect(tools.length).toBeGreaterThan(0)
      const missing = tools.filter((t) => !spec.effects[t.name]).map((t) => t.name)
      expect(missing).toEqual([])
      // No stale entries for tools that are gone.
      expect(Object.keys(spec.effects).filter((n) => !tools.some((t) => t.name === n))).toEqual([])
      for (const t of KNOWN_READS[name]!) expect([t, spec.effects[t]]).toEqual([t, 'read'])
      for (const t of KNOWN_WRITES[name]!) expect([t, spec.effects[t]]).not.toEqual([t, 'read'])
      // The table and the integration's own annotations agree: a `read` tool says readOnlyHint, a tool that says it
      // writes is never `read`.
      for (const t of tools) {
        if (spec.effects[t.name] === 'read') expect([t.name, t.annotations?.readOnlyHint]).toEqual([t.name, true])
        if (t.annotations?.readOnlyHint === false) expect([t.name, spec.effects[t.name]]).not.toEqual([t.name, 'read'])
      }
    })
  }

  it('falls back to the annotations for a tool missing from the table', () => {
    const spec = { effects: { a: 'idempotent' as const } }
    expect(integrationEffect(spec, { name: 'a', annotations: { readOnlyHint: true } })).toBe('idempotent')
    expect(integrationEffect(spec, { name: 'b', annotations: { readOnlyHint: true } })).toBe('read')
    expect(integrationEffect(spec, { name: 'c', annotations: { idempotentHint: true } })).toBe('idempotent')
    expect(integrationEffect(spec, { name: 'd', annotations: { idempotentHint: true, destructiveHint: true } })).toBe(
      'non_idempotent',
    )
    expect(integrationEffect(spec, { name: 'e' })).toBe('non_idempotent')
  })
})
