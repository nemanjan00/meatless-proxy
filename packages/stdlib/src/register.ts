import type { ToolRegistry } from '@mp/tools'
import { createKit } from './kit.ts'
import { registerAppTools } from './tools/apps.ts'
import { registerArtifactTools } from './tools/artifacts.ts'
import { registerChatTools } from './tools/chat.ts'
import { registerChecklistTools } from './tools/checklist.ts'
import { registerCodeTools } from './tools/code.ts'
import { registerDatabaseTools } from './tools/databases.ts'
import { registerDirectoryTools } from './tools/directory.ts'
import { registerEnvTools } from './tools/env.ts'
import { registerWebhookTools } from './tools/webhooks.ts'
import { registerEventTools } from './tools/events.ts'
import { registerGitTools } from './tools/git.ts'
import { registerImportFiles } from './tools/import-files.ts'
import { registerProposalTools } from './tools/proposals.ts'
import { registerImageTools } from './tools/images.ts'
import { registerKnowledgeTools } from './tools/knowledge.ts'
import { registerProjectTools } from './tools/projects.ts'
import { registerScheduleTools } from './tools/schedule.ts'
import { registerSessionTools } from './tools/sessions.ts'
import { registerSkillSourceTools } from './tools/skill-sources.ts'
import { registerTimeTools } from './tools/time.ts'
import { registerToolTools } from './tools/tools.ts'
import { registerWebTools } from './tools/web.ts'
import type { StdlibDeps } from './types.ts'
import { nodeWorktreeFs } from './worktree-fs.ts'

/**
 * Registers every stdlib tool on the registry and returns their names, in
 * registration order. The git tools need `deps.git`, the env tools
 * `deps.containers`, the code tools `deps.sandbox`, projects.create_local `deps.localProjects`; without them those tools aren't registered.
 * tools.find and tools.load (tools on demand) are registered unless `config.toolsOnDemand` is false.
 */
export function registerStdlib(registry: ToolRegistry, deps: StdlibDeps): string[] {
  const kit = createKit(registry, deps)
  registerSessionTools(kit)
  registerChatTools(kit)
  registerEventTools(kit)
  registerWebhookTools(kit)
  registerDirectoryTools(kit)
  registerKnowledgeTools(kit)
  registerChecklistTools(kit)
  registerTimeTools(kit)
  registerScheduleTools(kit)
  registerImageTools(kit)
  registerWebTools(kit)
  registerProposalTools(kit)
  registerSkillSourceTools(kit)
  if (deps.artifacts) registerArtifactTools(kit, deps.artifacts)
  if (deps.apps) registerAppTools(kit, deps.apps)
  if (deps.databases) registerDatabaseTools(kit, deps.databases)
  if (deps.config.toolsOnDemand !== false) registerToolTools(kit)
  if (deps.localProjects) registerProjectTools(kit, deps.localProjects)
  if (deps.git) registerGitTools(kit, deps.git, deps.worktreeFs ?? nodeWorktreeFs())
  if (deps.git) registerImportFiles(kit, deps.git, deps.worktreeFs ?? nodeWorktreeFs())
  if (deps.containers) registerEnvTools(kit, deps.containers)
  if (deps.sandbox)
    registerCodeTools(kit, deps.sandbox, {
      ...(deps.config.codeMaxToolCalls !== undefined ? { maxToolCalls: deps.config.codeMaxToolCalls } : {}),
    })
  return [...kit.names]
}
