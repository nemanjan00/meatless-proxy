import type * as Api from '@mp/api'
import type { Json } from '@mp/core'
import { formatSourceRef, githubUrl, parseSkillPlace } from '@mp/skills'
import { SKILL_INSTALL, type SkillInstallPayload, parseSkillInstall } from '@mp/stdlib'
import type { Services } from '../services.ts'
import { skillPlaceNamer } from '../knowledge/skill-channels.ts'
import { parseSkillScope } from '../knowledge/skills.ts'
import type { Proposal, ProposalHandler } from './index.ts'

/** `#name` for a place when known, else the place. */
async function channelLabel(s: Services, place: string): Promise<string> {
  const name = await skillPlaceNamer(s)(place).catch(() => undefined)
  return name ? `#${name}` : place
}

/**
 * `skill.install` (docs/spec.md "Public skill sources"): an employee suggests a public skill; approving
 * installs it like Skills → Browse does, with its provenance. Nothing in it runs.
 */
export function skillProposalHandlers(s: Services): Record<string, ProposalHandler> {
  return {
    [SKILL_INSTALL]: {
      async check(payload) {
        const p = parseSkillInstall(payload)
        if (p.scope.type === 'project') await s.directory.projects.require(p.scope.projectId!)
        // A harness channel must exist; Slack and Telegram ids are taken as given (checked for their format).
        if (p.scope.type === 'channel') await parseSkillScope(s, p.scope)
        return p as Record<string, Json>
      },
      async apply(p, actor, save) {
        const x = p.data.payload as SkillInstallPayload
        // A resumed approval finds the skill it installed.
        const prev = p.data.result?.skillId
        if (typeof prev === 'string' && (await s.skills.get(prev))) return { skillId: prev }
        const k = await s.skillSources.install(
          {
            repo: x.repo,
            ...(x.ref ? { ref: x.ref } : {}),
            path: x.path,
            scope: x.scope,
            name: x.name,
            ...(x.pack ? { pack: true } : {}),
            ...(x.alwaysApply !== undefined ? { alwaysApply: x.alwaysApply } : {}),
          },
          { actor },
        )
        const result = { skillId: k.id }
        await save(result)
        return result
      },
      async done(p) {
        const x = p.data.payload as SkillInstallPayload
        const id = p.data.result?.skillId as string | undefined
        const where =
          x.scope.type === 'project'
            ? `for ${(await s.directory.projects.get(x.scope.projectId!))?.data.name ?? x.scope.projectId}`
            : x.scope.type === 'channel'
              ? `for the channel ${await channelLabel(s, x.scope.place!)} (offered only in work there${
                  x.alwaysApply ? `; ${x.alwaysApply === true ? 'it is' : `${x.alwaysApply} is`} applied always there` : ''
                })`
              : 'company-wide'
        if (x.pack)
          return `The skill pack ${x.name} is installed ${where} (its first skill is ${id}): skills.list shows its skills, and skills.load names each one's folder under /skills. It is external content, so it comes marked as such.`
        return `The skill ${x.name} (${id}) is installed ${where}: load it with skills.load. It is external content, so it comes marked as such.`
      },
    },
  }
}

/** The review page's view of a `skill.install` proposal. */
export async function skillProposalView(s: Services, p: Proposal): Promise<Api.SkillInstallProposal> {
  const x = p.data.payload as SkillInstallPayload
  const pid = x.scope?.type === 'project' ? x.scope.projectId : undefined
  const project = pid ? await s.directory.projects.get(pid) : null
  const place = x.scope?.type === 'channel' ? x.scope.place : undefined
  const parsed = place ? parseSkillPlace(place) : null
  const name = place ? await skillPlaceNamer(s)(place).catch(() => undefined) : undefined
  const id = p.data.result?.skillId
  return {
    id: formatSourceRef({ repo: x.repo, ...(x.ref ? { ref: x.ref } : {}), ...(x.path ? { path: x.path } : {}) }),
    repo: x.repo,
    path: x.path,
    ...(x.ref ? { ref: x.ref } : {}),
    url: githubUrl(x.repo, x.ref ?? 'HEAD', x.path),
    name: x.name,
    description: x.description,
    project: pid ? { id: pid, name: project?.data.name ?? pid } : null,
    ...(place && parsed
      ? { channel: { place, integration: parsed.integration, channel: parsed.channel, ...(name ? { name } : {}) } }
      : {}),
    ...(x.alwaysApply !== undefined ? { alwaysApply: x.alwaysApply } : {}),
    ...(x.reason ? { reason: x.reason } : {}),
    ...(typeof id === 'string' ? { installedSkillId: id } : {}),
    ...(x.pack ? { pack: true } : {}),
  }
}
