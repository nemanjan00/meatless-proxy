import { globMatch } from '@mp/core'

/**
 * Tools on demand (`TOOLS_ON_DEMAND`): a session is offered its everyday tools (the core set) and loads
 * the rest when it needs them (`tools.find`, `tools.load`, or by calling one by name). Every model call
 * carries the definitions of the tools it is offered, so the rarely used ones only cost context in the
 * sessions that use them. The session's toolset stays the permission boundary: only tools in it, and
 * allowed, are offered or loaded.
 */

/** The tools that load the others. A session without them in its toolset is offered all of its tools. */
export const LOADER_TOOLS: readonly string[] = ['tools.find', 'tools.load']

/**
 * The everyday tools, offered from the start: replies, reading and writing code, environments, the
 * session tools that script and manage work and context, memory, time, and the most used tools of each
 * first-party integration. Every other MCP server's tools load on demand, one group per server.
 */
export const CORE_TOOLS: readonly string[] = [
  // Reports, dashboards and big tables become an artifact people open by link, then are shared.
  'artifacts.publish',
  'artifacts.share',
  'chat.attachment_text',
  'chat.post',
  'chat.react',
  'chat.read',
  'chat.reply',
  // A session with a checklist (a procedure's, a template's) checks items with evidence before it may finish.
  'checklist.check',
  'checklist.show',
  'code.run',
  'directory.find_contact',
  'directory.find_procedure',
  'directory.find_project',
  'directory.get_contact',
  'directory.get_project',
  'directory.projects_of',
  'directory.update_contact',
  'docs.read',
  'docs.search',
  // The HR tools are opt-in: only an HR employee has them, and it uses them in every hiring conversation.
  'employees.get',
  'employees.list',
  'employees.propose',
  'employees.propose_change',
  'env.exec',
  // Running something for a person ends with a link for them: the share, not a guessed host.
  'env.share',
  'env.up',
  'fs.list',
  'fs.read',
  'fs.share',
  'fs.write',
  'git.checkout',
  'git.commit',
  'git.diff',
  'git.edit_file',
  'git.list_files',
  'git.push',
  'git.read_file',
  'git.status',
  'git.write_file',
  'image.view',
  'memory.recall',
  'memory.remember',
  'procedures.run',
  'proposals.status',
  'projects.list_files',
  'projects.read_file',
  'sessions.commit',
  'sessions.compact',
  'sessions.create',
  'sessions.discard',
  'sessions.finish',
  'sessions.fork',
  'sessions.get',
  'sessions.message',
  'sessions.offload',
  'sessions.restore',
  'sessions.rewind',
  'sessions.save_metadata',
  'sessions.wait',
  'skills.list',
  'skills.search',
  'skills.load',
  'time.now',
  'time.sleep',
  'tools.find',
  'tools.load',
  'web.fetch',
  'mcp.slack.post_message',
  'mcp.slack.react',
  'mcp.slack.read_thread',
  'mcp.slack.reply',
  'mcp.gitlab.create_merge_request',
  'mcp.gitlab.get_file',
  'mcp.gitlab.list_tree',
  'mcp.github.create_pull_request',
  'mcp.github.get_file',
  'mcp.github.list_tree',
  'mcp.linear.comment',
  'mcp.linear.get_issue',
]

export interface ToolGroup {
  /** Short name, also matched by tools.find. */
  name: string
  /** What the tools are for, in a few words. */
  about: string
  /** Tool names or patterns (`globMatch`); core tools among them are not on demand. */
  tools: string[]
  /** The tools as the prompt lists them. */
  list: string
}

/** The tools loaded on demand, by what they are for. The prompt lists one line per group. */
export const ON_DEMAND_GROUPS: readonly ToolGroup[] = [
  {
    name: 'scheduling',
    about: 'reminders, recurring reports, coming back later',
    tools: ['schedule.*', 'sessions.follow_up'],
    list: 'schedule.create/list/update/cancel/run_now, sessions.follow_up',
  },
  {
    name: 'triggers',
    about: 'start work on matching events, incoming webhooks',
    tools: ['triggers.*', 'webhooks.*'],
    list: 'triggers.create/list/update/disable, webhooks.create/list/update',
  },
  {
    name: 'subscriptions',
    about: 'events about a ticket, merge request or thread delivered here',
    tools: ['subscriptions.*'],
    list: 'subscriptions.subscribe/list/unsubscribe',
  },
  {
    name: 'chat',
    about: 'channels and members, editing, search, saving attachments',
    tools: ['chat.*'],
    list: 'chat.create_channel/add_member/remove_member/invite/archive/edit/delete/search/save_attachment',
  },
  {
    name: 'sessions',
    about: 'fan-out, finding and linking sessions, outcomes, a table of contents of your history, templates',
    tools: ['sessions.*'],
    list: 'sessions.loop/list/search/look_up/tree/contents/link/unlink/save_template',
  },
  {
    name: 'checklists',
    about: 'adding items, asking for a review',
    tools: ['checklist.*'],
    list: 'checklist.add_item/request_review',
  },
  {
    name: 'docs and memory',
    about: 'writing knowledge docs, memory upkeep',
    tools: ['docs.*', 'memory.*'],
    list: 'docs.write/write_chapter/list/backlinks, memory.verify/forget/link',
  },
  {
    name: 'files and git',
    about: 'moving files, git history, merging new base commits',
    tools: ['fs.*', 'code.*', 'git.*'],
    list: 'fs.move/delete, code.reset, git.log/sync',
  },
  {
    name: 'databases',
    about:
      "reading your databases directly (SQL, Redis, MongoDB, Elasticsearch) and the queries you've saved, on them or through read-only MCP tools",
    tools: ['db.*', 'queries.*'],
    list: 'db.list/schema/query, queries.search/run/save/delete',
  },
  {
    name: 'artifacts',
    about:
      "your published artifacts: listing them, reading one back to change it, their data (form answers, a tracker's rows), answering their questions, the page guide",
    tools: ['artifacts.*', 'whiteboard.*'],
    list: 'artifacts.list/get/data/answer/guide, whiteboard.read/apply',
  },
  {
    name: 'apps',
    about:
      'server apps people use at a stable address that sleep when idle: making one on a project, deploying a commit, logs, reading its database, rolling back',
    tools: ['apps.*'],
    list: 'apps.create/deploy/config/list/get/logs/sql/rollback/restart/share',
  },
  {
    name: 'environments',
    about:
      'live previews, revoking shares, desktop screenshots, capturing a UI change (screenshots and a demo video), logs, stopping',
    tools: ['env.*'],
    list: 'env.status/preview/unshare/screenshot/capture/logs/down',
  },
  {
    name: 'skills',
    about: 'the public skill catalog: finding a public skill, proposing an install',
    tools: ['skills.*'],
    list: 'skills.search_public/propose_install',
  },
  {
    name: 'projects',
    about: 'branches awaiting review, harness-hosted local projects, importing your files into a project, procedure details',
    tools: ['projects.*', 'directory.*'],
    list: 'projects.branches/create_local/import_files, directory.get_procedure',
  },
  {
    name: 'slack',
    about: 'forms, files, channels, users, DMs',
    tools: ['mcp.slack.*'],
    list: 'mcp.slack.ask/upload_file/get_file/post_blocks/read_channel/search/list_channels/lookup_user/open_dm/update_message/unreact',
  },
  {
    name: 'telegram',
    about: 'messages, files and chats in Telegram',
    tools: ['mcp.telegram.*'],
    list: 'mcp.telegram.send_message/reply/react/read_messages/get_file/upload_file/edit_message/get_chat/unreact',
  },
  {
    name: 'whatsapp',
    about: 'messages, files and templates on WhatsApp',
    tools: ['mcp.whatsapp.*'],
    list: 'mcp.whatsapp.send_message/reply/react/read_messages/get_file/upload_file/list_templates/send_template',
  },
  {
    name: 'gitlab',
    about: 'merge request reviews, issues, pipelines, job logs',
    tools: ['mcp.gitlab.*'],
    list: 'mcp.gitlab.get_merge_request/merge_request_changes/comment_merge_request/reply_discussion/pipeline_status/job_log/get_issue/create_issue…',
  },
  {
    name: 'github',
    about: 'pull request reviews, issues, Actions runs, job logs',
    tools: ['mcp.github.*'],
    list: 'mcp.github.get_pull_request/pull_request_changes/comment_pull_request/reply_review_comment/checks_status/job_log/get_issue/create_issue…',
  },
  {
    name: 'linear',
    about: 'searching, creating and updating issues',
    tools: ['mcp.linear.*'],
    list: 'mcp.linear.search_issues/create_issue/update_issue/list_teams…',
  },
]

const core = new Set(CORE_TOOLS)

/** The MCP server of an `mcp.<server>.<tool>` name. */
const serverOf = (name: string) => /^mcp\.([^.]+)\./.exec(name)?.[1]

/**
 * The group of any other MCP server's tools. Live, an employee with a few servers (analytics, billing,
 * support) carried 160 tool definitions in every model call, most of a 110k-token prompt.
 */
function serverGroup(server: string, names: readonly string[] = []): ToolGroup {
  const short = names.filter((n) => serverOf(n) === server && !core.has(n)).map((n) => n.slice(`mcp.${server}.`.length))
  const shown = short.slice(0, 8)
  return {
    name: server,
    about: `the ${server} MCP server`,
    tools: [`mcp.${server}.*`],
    list: short.length ? `mcp.${server}.${shown.join('/')}${short.length > shown.length ? '…' : ''}` : `mcp.${server}.*`,
  }
}

/** Whether a tool waits to be loaded: it belongs to an on-demand group (or any MCP server) and isn't a core tool. */
export function isOnDemandTool(name: string): boolean {
  if (core.has(name)) return false
  return ON_DEMAND_GROUPS.some((g) => g.tools.some((p) => globMatch(p, name))) || !!serverOf(name)
}

/** The group of an on-demand tool. */
export function groupOf(name: string): ToolGroup | undefined {
  if (core.has(name)) return undefined
  const fixed = ON_DEMAND_GROUPS.find((g) => g.tools.some((p) => globMatch(p, name)))
  if (fixed) return fixed
  const server = serverOf(name)
  return server ? serverGroup(server) : undefined
}

/**
 * The on-demand groups that have tools among `names` (the tools the employee may use): the fixed ones
 * with at least one, then one per other MCP server. Without `names`, every fixed group.
 */
export function groupsFor(names?: readonly string[]): ToolGroup[] {
  if (!names) return [...ON_DEMAND_GROUPS]
  const waiting = names.filter(isOnDemandTool)
  const fixed = ON_DEMAND_GROUPS.filter((g) => waiting.some((n) => g.tools.some((p) => globMatch(p, n))))
  const servers = [
    ...new Set(
      waiting.filter((n) => !ON_DEMAND_GROUPS.some((g) => g.tools.some((p) => globMatch(p, n)))).map((n) => serverOf(n)!),
    ),
  ].sort()
  return [...fixed, ...servers.map((sv) => serverGroup(sv, names))]
}

/**
 * Which tools of a toolset wait to be loaded, or undefined when the toolset can't load tools (no
 * tools.load in it: a router context, a reviewer, a narrowed template) and so is offered whole.
 */
export function onDemandFor(toolset: readonly string[]): ((name: string) => boolean) | undefined {
  return toolset.includes('tools.load') ? isOnDemandTool : undefined
}

/** The tools of a toolset offered now: the core ones and the ones loaded. */
export function offeredTools(toolset: readonly string[], loaded: readonly string[]): string[] {
  const on = onDemandFor(toolset)
  if (!on) return [...toolset]
  const have = new Set(loaded)
  return toolset.filter((n) => !on(n) || have.has(n))
}

/**
 * The prompt section naming what can be loaded, one line per group, of the groups that have tools among
 * `names` (the employee's tools): a group it can't use isn't offered (live, briefs kept trying Linear tools
 * an employee without Linear was told about).
 */
export function onDemandPromptSection(names?: readonly string[]): string {
  return `## Tools on demand
Your everyday tools are loaded; these load when you need them: tools.find { query } searches them, tools.load { names } adds them from your next step for the rest of this session (calling one by name loads it too). Look before saying you can't do something.
${groupsFor(names)
  .map((g) => `- ${g.name[0]!.toUpperCase()}${g.name.slice(1)} (${g.about}): ${g.list}`)
  .join('\n')}`
}
