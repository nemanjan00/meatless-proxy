import {
  type ApiRecord,
  ApiRequestError,
  type ChannelData,
  type ContactData,
  type EmployeeData,
  type EmployeeIntegrations,
  type IntegrationSetupStatus,
  type IntegrationsOverview,
  type Json,
  type ProjectData,
  type SetupApi,
  type SetupChecklist,
  type SetupChecklistStep,
  type SetupResult,
  type SetupStep,
  type SshKeyInfo,
  type TriggerData,
} from '@mp/api'
import { EMP, type MockDb, mockId } from './data.ts'
import { type MockGitlabProject, mockGitlabPage, mockGitlabProtection, moreGitlabProjects } from './gitlab-projects.ts'
import { mockRepoKey } from './projects.ts'
import { MOCK_PRESETS } from './proposals.ts'

/** What the setup mock borrows from the mock API. */
export interface MockSetupHelpers {
  db: MockDb
  iso(): string
  delay<T>(v: T): Promise<T>
  write<T extends Record<string, unknown>>(kind: string, id: string, data: T): ApiRecord<T>
  get<T>(kind: string, id: string): ApiRecord<T> | undefined
  all<T>(kind: string): ApiRecord<T>[]
}

const MOCK_PUBLIC_URL = 'https://mp.example.com'

/**
 * What the demo GitLab account can reach: payments-api (the Payments project's repository already), invoices and
 * infra, then 150 more for the setup's search and paging.
 */
const GITLAB_PROJECTS: MockGitlabProject[] = [
  {
    id: 1,
    path: 'acme/payments-api',
    name: 'payments-api',
    description: 'The payments API.',
    web: 'https://git.example.com/acme/payments-api',
    http: 'https://git.example.com/acme/payments-api.git',
    ssh: 'git@git.example.com:acme/payments-api.git',
  },
  {
    id: 2,
    path: 'acme/invoices',
    name: 'Invoices service',
    description: 'Invoice PDFs and the monthly run.',
    web: 'https://git.example.com/acme/invoices',
    http: 'https://git.example.com/acme/invoices.git',
    ssh: 'git@git.example.com:acme/invoices.git',
  },
  {
    id: 3,
    path: 'acme/infra',
    name: 'infra',
    description: 'Clusters and deploy tooling.',
    web: 'https://git.example.com/acme/infra',
    http: 'https://git.example.com/acme/infra.git',
    ssh: 'git@git.example.com:acme/infra.git',
  },
  ...moreGitlabProjects(),
]
/** The three the setup status step shows. */
const FIRST_GITLAB_PROJECTS = GITLAB_PROJECTS.slice(0, 3)
const SCOPES = 'app_mentions:read, channels:history, channels:read, chat:write, im:history, reactions:write, users:read'

/** A fake, stable public key per employee (never a real key). */
function fakeKey(seed: string, n: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let h = 2166136261 ^ n
  let body = ''
  for (let i = 0; i < 43; i++) {
    h = Math.imul(h ^ (seed.charCodeAt(i % seed.length) + i), 16777619)
    body += alphabet[(h >>> 0) % 64]
  }
  return {
    publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${body} ${seed}@vegan`,
    fingerprint: `SHA256:${body.split('').reverse().join('')}`,
  }
}

type Stage = Record<string, Record<string, SetupStep['status']>>

/**
 * Setup state per employee: the demo employee has Slack connected, GitLab needing attention
 * (a token that expires soon, its SSH key not added, Maintainer on one project) and Linear
 * not set up.
 */
const INITIAL: Record<string, Stage> = {
  [EMP.billing]: {
    slack: { app: 'done', tokens: 'done', events: 'done', channels: 'done', routing: 'done' },
    telegram: { bot: 'done', webhook: 'done', groups: 'todo', routing: 'done' },
    whatsapp: { number: 'todo', webhook: 'todo', people: 'done', routing: 'todo' },
    gitlab: {
      instance: 'done',
      account: 'done',
      token: 'warning',
      'ssh-key': 'todo',
      projects: 'warning',
      webhooks: 'done',
      routing: 'todo',
    },
    github: {
      instance: 'done',
      account: 'todo',
      token: 'todo',
      'ssh-key': 'todo',
      repositories: 'todo',
      webhooks: 'todo',
      routing: 'todo',
    },
    linear: { 'api-key': 'todo', webhook: 'todo', routing: 'todo' },
  },
  [EMP.infra]: {
    slack: { app: 'done', tokens: 'done', events: 'todo', channels: 'todo', routing: 'todo' },
    telegram: { bot: 'todo', webhook: 'todo', groups: 'todo', routing: 'todo' },
    whatsapp: { number: 'todo', webhook: 'todo', people: 'done', routing: 'todo' },
    gitlab: {
      instance: 'done',
      account: 'done',
      token: 'done',
      'ssh-key': 'done',
      projects: 'done',
      webhooks: 'done',
      routing: 'done',
    },
    github: {
      instance: 'done',
      account: 'done',
      token: 'done',
      'ssh-key': 'done',
      repositories: 'done',
      webhooks: 'done',
      routing: 'done',
    },
    linear: { 'api-key': 'done', webhook: 'todo', routing: 'todo' },
  },
}

const blank = (): Stage => ({
  slack: { app: 'todo', tokens: 'todo', events: 'todo', channels: 'todo', routing: 'todo' },
  telegram: { bot: 'todo', webhook: 'todo', groups: 'todo', routing: 'todo' },
  whatsapp: { number: 'todo', webhook: 'todo', people: 'done', routing: 'todo' },
  gitlab: {
    instance: 'done',
    account: 'todo',
    token: 'todo',
    'ssh-key': 'todo',
    projects: 'todo',
    webhooks: 'todo',
    routing: 'todo',
  },
  github: {
    instance: 'done',
    account: 'todo',
    token: 'todo',
    'ssh-key': 'todo',
    repositories: 'todo',
    webhooks: 'todo',
    routing: 'todo',
  },
  linear: { 'api-key': 'todo', webhook: 'todo', routing: 'todo' },
})

const TOKEN_OF: Record<string, string> = {
  slack: 'tokens',
  telegram: 'bot',
  whatsapp: 'number',
  gitlab: 'token',
  github: 'token',
  linear: 'api-key',
}
const LABEL: Record<string, string> = {
  slack: 'Slack',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  gitlab: 'GitLab',
  github: 'GitHub',
  linear: 'Linear',
}
/** The integrations in the order the employee page shows them. */
const NAMES = ['slack', 'telegram', 'whatsapp', 'gitlab', 'github', 'linear']
const SECRETS: Record<string, { name: string; label: string; placeholder: string }[]> = {
  slack: [
    { name: 'SLACK_BOT_TOKEN', label: 'Bot User OAuth Token', placeholder: 'xoxb-…' },
    { name: 'SLACK_SIGNING_SECRET', label: 'Signing Secret', placeholder: '32 hex characters' },
  ],
  telegram: [
    { name: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', placeholder: '123456789:AA…' },
    { name: 'TELEGRAM_WEBHOOK_SECRET', label: 'Webhook secret token (optional: “Register webhook” makes one)', placeholder: '' },
  ],
  whatsapp: [
    { name: 'WHATSAPP_PHONE_NUMBER_ID', label: 'Phone number ID (not the number)', placeholder: '15 or so digits' },
    { name: 'WHATSAPP_ACCESS_TOKEN', label: 'System user access token', placeholder: 'EAA…' },
    { name: 'WHATSAPP_APP_SECRET', label: 'App secret', placeholder: '32 hex characters' },
    {
      name: 'WHATSAPP_BUSINESS_ACCOUNT_ID',
      label: 'WhatsApp Business Account ID (for templates)',
      placeholder: '15 or so digits',
    },
  ],
  gitlab: [
    { name: 'GITLAB_TOKEN', label: 'Personal access token (api scope)', placeholder: 'glpat-…' },
    { name: 'GITLAB_BASE_URL', label: 'Instance URL (self-hosted only)', placeholder: 'https://gitlab.com' },
  ],
  github: [
    { name: 'GITHUB_TOKEN', label: 'Personal access token (fine-grained, or classic with repo)', placeholder: 'github_pat_…' },
    { name: 'GITHUB_BASE_URL', label: 'Instance URL (GitHub Enterprise Server only)', placeholder: 'https://github.com' },
  ],
  linear: [
    { name: 'LINEAR_API_KEY', label: 'Personal API key', placeholder: 'lin_api_…' },
    { name: 'LINEAR_WEBHOOK_SECRET', label: 'Webhook signing secret', placeholder: 'lin_wh_…' },
  ],
}

const s = (id: string, title: string, status: SetupStep['status'], detail: string, data?: Record<string, Json>): SetupStep => ({
  id,
  title,
  status,
  detail,
  ...(data ? { data } : {}),
})

/** The setup API over the mock database (see packages/api/src/setup.ts). */
export function createMockSetupApi(h: MockSetupHelpers): SetupApi {
  let setupDismissed = false
  const stages = new Map<string, Stage>()
  const keys = new Map<string, SshKeyInfo>()
  let rotations = 0
  const stageOf = (id: string) => {
    let st = stages.get(id)
    if (!st) {
      st = structuredClone(INITIAL[id] ?? blank())
      stages.set(id, st)
    }
    return st
  }
  const employee = (id: string) => {
    const e = h.get<EmployeeData>('employee', id)
    if (!e) throw new ApiRequestError(404, 'not_found', `employee ${id} not found`)
    return e
  }
  const handleOf = (e: ApiRecord<EmployeeData>) => e.key ?? e.data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const keyOf = (id: string): SshKeyInfo => {
    let k = keys.get(id)
    if (!k) {
      const e = employee(id)
      const { publicKey, fingerprint } = fakeKey(handleOf(e), 0)
      k = { publicKey, fingerprint, createdAt: e.createdAt }
      keys.set(id, k)
    }
    return k
  }
  const hookUrl = (name: string, id: string) => `${MOCK_PUBLIC_URL}/webhooks/${name}/${id}`

  /** The harness project with a repository of this GitLab project, and whether the employee is on it. */
  const addedOf = (employeeId: string, g: MockGitlabProject) => {
    const keys = new Set([g.ssh, g.http].map(mockRepoKey))
    const p = h
      .all<ProjectData>('project')
      .find((x) =>
        (x.data.repositories ?? []).some((r) => keys.has(mockRepoKey(r.url)) || (r.httpUrl && keys.has(mockRepoKey(r.httpUrl)))),
      )
    if (!p) return null
    const contactId = h.get<EmployeeData>('employee', employeeId)?.data.contactId
    return { projectId: p.id, name: p.data.name, linked: h.db.links.some((l) => l.from.id === contactId && l.to.id === p.id) }
  }
  /** The GitLab projects the demo account reaches, with their access and whether each is a harness project yet. */
  const gitlabProjects = (employeeId: string, warn: boolean) =>
    FIRST_GITLAB_PROJECTS.map((g) => {
      const maintainer = warn && g.id === 3
      return {
        id: g.id,
        path: g.path,
        webUrl: g.web,
        accessLevel: maintainer ? 40 : 30,
        role: maintainer ? 'Maintainer' : 'Developer',
        defaultBranch: 'main',
        protected: true,
        added: addedOf(employeeId, g),
        warnings: maintainer ? ['Maintainer: it could merge or push to protected branches. Developer is recommended.'] : [],
      }
    })
  /** "Add as project": a harness project with the repository, or only a link when the harness has it already. */
  const addGitlabProjects = (employeeId: string, ids: unknown[]) => {
    const contactId = h.get<EmployeeData>('employee', employeeId)?.data.contactId
    if (!contactId) throw new ApiRequestError(404, 'not_found', 'employee not found')
    const created: string[] = []
    const linked: string[] = []
    const already: string[] = []
    for (const g of GITLAB_PROJECTS.filter((x) => ids.map(String).includes(String(x.id)))) {
      const a = addedOf(employeeId, g)
      const link = (projectId: string) =>
        h.db.links.push({
          id: mockId('lnk', ++h.db.seq),
          from: { kind: 'contact', id: contactId },
          to: { kind: 'project', id: projectId },
          role: 'member',
          data: {},
          createdAt: h.iso(),
        })
      if (a?.linked) already.push(g.path)
      else if (a) {
        link(a.projectId)
        linked.push(g.path)
      } else {
        const pid = mockId('pro', `g${++h.db.seq}`)
        h.write<ProjectData>('project', pid, {
          name: g.name,
          description: g.description,
          status: 'active',
          repositories: [{ url: g.ssh, httpUrl: g.http, defaultBranch: 'main' }],
        })
        link(pid)
        created.push(g.path)
      }
    }
    const parts = [
      created.length ? `Added ${created.length} project${created.length === 1 ? '' : 's'}: ${created.join(', ')}.` : '',
      linked.length
        ? `Linked it to ${linked.length} existing project${linked.length === 1 ? '' : 's'}: ${linked.join(', ')}.`
        : '',
      already.length ? `Already added: ${already.join(', ')}.` : '',
    ].filter(Boolean)
    return parts.join(' ') || 'Nothing to add.'
  }

  const stepsOf = (id: string, name: string): SetupStep[] => {
    const e = employee(id)
    const handle = handleOf(e)
    const st = stageOf(id)[name]!
    const minsAgo = (m: number) => new Date(h.db.now() - m * 60_000).toISOString()
    if (name === 'slack') {
      const manifest = slackManifestOf(e.data.name, handle, hookUrl('slack', id))
      return [
        s(
          'app',
          'Create the Slack app',
          st.app!,
          st.app === 'done'
            ? `The app is created; Slack sends its events to ${hookUrl('slack', id)}.`
            : 'Create the app from the manifest, then install it to the workspace.',
          {
            requestUrl: hookUrl('slack', id),
            createUrl: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`,
          },
        ),
        st.tokens === 'done'
          ? s('tokens', 'Install it and paste the tokens', 'done', `Signed in as @${handle} in Example Corp.`, {
              botUser: handle,
              team: 'Example Corp',
              teamUrl: 'https://example-corp.slack.com/',
              missingScopes: [],
              signingSecret: true,
            })
          : s('tokens', 'Install it and paste the tokens', 'todo', 'Paste the bot token and the signing secret.'),
        st.events === 'done'
          ? s('events', 'Events reach the harness', 'done', 'The last signed request from Slack arrived 4 minutes ago.', {
              lastAt: minsAgo(4),
              requestUrl: hookUrl('slack', id),
            })
          : s(
              'events',
              'Events reach the harness',
              'todo',
              'No signed request from Slack yet. Under Event Subscriptions, retry the request URL.',
              { requestUrl: hookUrl('slack', id) },
            ),
        st.channels === 'done'
          ? s('channels', 'Invite it to channels', 'done', 'In 3 channels. DMs to the app work without an invite.', {
              channels: [
                { id: 'C01', name: 'payments', private: false },
                { id: 'C02', name: 'billing-alerts', private: false },
                { id: 'C03', name: 'finance-ops', private: true },
              ],
              invite: `/invite @${handle}`,
            })
          : s(
              'channels',
              'Invite it to channels',
              'todo',
              `It isn’t in any channel yet. Run /invite @${handle} in each channel it should read or post in.`,
              {
                channels: [],
                invite: `/invite @${handle}`,
              },
            ),
        routing(
          st.routing!,
          'Slack',
          'Slack: mentions and DMs',
          'The recommended trigger sends mentions and DMs to the router context.',
        ),
      ]
    }
    if (name === 'telegram') {
      const bot = `${handle.replace(/-/g, '_')}_bot`
      return [
        st.bot === 'done'
          ? s('bot', 'Create the bot and paste its token', 'done', `Connected as @${bot}.`, { botId: 7000001, username: bot })
          : s('bot', 'Create the bot and paste its token', 'todo', 'Create a bot with @BotFather and paste the token it gives.'),
        st.webhook === 'done'
          ? s('webhook', 'Register the webhook', 'done', 'Registered; the last update arrived 4 minutes ago.', {
              url: hookUrl('telegram', id),
              secretSet: true,
              allowedUpdates: ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'message_reaction'],
            })
          : s(
              'webhook',
              'Register the webhook',
              'todo',
              'Register the webhook: the harness sets it with a secret token it generates.',
              {
                url: hookUrl('telegram', id),
                secretSet: false,
                allowedUpdates: ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'message_reaction'],
              },
            ),
        ...(st.bot === 'done'
          ? [
              st.groups === 'done'
                ? s(
                    'groups',
                    'Add it to groups',
                    'done',
                    'Privacy mode is off: in groups it reads every message, and answers when mentioned or replied to.',
                    {
                      optional: true,
                      readsAll: true,
                    },
                  )
                : s(
                    'groups',
                    'Add it to groups',
                    'todo',
                    'Privacy mode is on: in groups it sees only mentions of it, replies to it and commands. That’s enough to answer when asked; turn it off with BotFather’s /setprivacy for read_messages to see whole conversations.',
                    { optional: true, readsAll: false },
                  ),
            ]
          : []),
        routing(
          st.routing!,
          'Telegram',
          'Telegram: mentions and DMs',
          'The recommended trigger sends its mentions and DMs to the router context.',
        ),
      ]
    }
    if (name === 'whatsapp') {
      const url = hookUrl('whatsapp', id)
      return [
        st.number === 'done'
          ? s('number', 'Connect its business number', 'done', 'Connected as Example Corp, +1 555 0100.', {
              number: '+1 555 0100',
              name: 'Example Corp',
              templates: true,
            })
          : s(
              'number',
              'Connect its business number',
              'todo',
              'Paste the number’s ID, an access token and the app’s secret from Meta’s dashboard.',
            ),
        st.webhook === 'done'
          ? s('webhook', 'Receive its messages', 'done', 'Connected; the last notification arrived 4 minutes ago.', {
              url,
              verifyToken: '5e1f0c0a9b',
            })
          : s('webhook', 'Receive its messages', 'todo', 'Meta doesn’t send this number’s messages here yet.', {
              url,
              ...(st.number === 'done' ? { verifyToken: '5e1f0c0a9b' } : {}),
            }),
        s(
          'people',
          'Decide who may write to it',
          'done',
          'Only people you link. Everyone else is ignored, whatever name they use.',
          {
            open: false,
          },
        ),
        routing(
          st.routing!,
          'WhatsApp',
          'WhatsApp: messages',
          'The recommended trigger sends its messages to the router context.',
        ),
      ]
    }
    if (name === 'gitlab') {
      const key = keyOf(id)
      const connected = st.token !== 'todo'
      return [
        s(
          'instance',
          'GitLab instance',
          'done',
          'gitlab.com. For a self-hosted instance, set its URL below or GITLAB_BASE_URL on the server.',
          {
            baseUrl: 'https://gitlab.com',
            source: 'default',
            adminUsersUrl: 'https://gitlab.com/admin/users/new',
            serviceAccountsDocs: 'https://docs.gitlab.com/user/profile/service_accounts/',
          },
        ),
        connected
          ? s('account', 'A service account for the employee', 'done', `@${handle}, a service account.`, {
              username: handle,
              name: `${e.data.name} (AI)`,
              avatarUrl: null,
              serviceAccount: true,
            })
          : s(
              'account',
              'A service account for the employee',
              'todo',
              'Create an account for the employee, then paste its token below.',
            ),
        st.token === 'warning'
          ? s('token', 'Paste its access token', 'warning', 'The token expires in 12 days (2026-10-11): rotate it.', {
              scopes: ['api'],
              expiresAt: '2026-10-11',
              daysLeft: 12,
            })
          : st.token === 'done'
            ? s('token', 'Paste its access token', 'done', 'Works, with the api scope; expires 2027-06-30.', {
                scopes: ['api'],
                expiresAt: '2027-06-30',
              })
            : s('token', 'Paste its access token', 'todo', 'A personal access token of the account, with the api scope.'),
        s(
          'ssh-key',
          'Add its SSH key',
          st['ssh-key']!,
          st['ssh-key'] === 'done'
            ? `On @${handle} as “vegan ${handle}”.`
            : connected
              ? `Not on @${handle} yet. Add it, so the employee can push over SSH.`
              : 'Needs a working token, or add the key by hand.',
          { publicKey: key.publicKey, fingerprint: key.fingerprint, title: `vegan ${handle}` },
        ),
        st.projects === 'todo'
          ? s('projects', 'Give it access to projects', 'todo', 'Needs a working token.')
          : s(
              'projects',
              'Give it access to projects',
              st.projects!,
              st.projects === 'warning'
                ? '1 of 3 projects need attention.'
                : 'Developer on 3 projects, with protected default branches.',
              { projects: gitlabProjects(id, st.projects === 'warning') as unknown as Json },
            ),
        s(
          'webhooks',
          'Webhooks',
          st.webhooks!,
          st.webhooks === 'done'
            ? 'The last event arrived 12 minutes ago.'
            : 'The harness registers them on every GitLab repository of the projects the employee is on. Link a repository to one of its projects.',
          {
            url: hookUrl('gitlab', id),
            provisioning: true,
            reason: null,
            lastReceivedAt: st.webhooks === 'done' ? minsAgo(12) : null,
            hooks:
              st.webhooks === 'done'
                ? [
                    {
                      project: 'example/invoices',
                      status: 'ok',
                      error: null,
                      url: hookUrl('gitlab', id),
                      lastOkAt: minsAgo(300),
                      lastReceivedAt: minsAgo(55),
                    },
                    {
                      project: 'example/payments-api',
                      status: 'ok',
                      error: null,
                      url: hookUrl('gitlab', id),
                      lastOkAt: minsAgo(300),
                      lastReceivedAt: minsAgo(12),
                    },
                  ]
                : [],
          },
        ),
        routing(
          st.routing!,
          'GitLab',
          `GitLab: issues assigned to @${handle}`,
          'The recommended trigger sends open issues assigned to it to the router context.',
        ),
      ]
    }
    if (name === 'github') {
      const key = keyOf(id)
      const connected = st.token !== 'todo'
      return [
        s(
          'instance',
          'GitHub instance',
          'done',
          'github.com. For GitHub Enterprise Server, set its URL below or GITHUB_BASE_URL on the server.',
          {
            baseUrl: 'https://github.com',
            source: 'default',
            signupUrl: 'https://github.com/signup',
          },
        ),
        connected
          ? s('account', 'A machine user for the employee', 'done', `@${handle}-bot.`, {
              login: `${handle}-bot`,
              name: `${e.data.name} (AI)`,
              webUrl: `https://github.com/${handle}-bot`,
            })
          : s(
              'account',
              'A machine user for the employee',
              'todo',
              'Create a GitHub account for the employee, then paste its token below.',
            ),
        connected
          ? s('token', 'Paste its access token', 'done', 'Works, a fine-grained token; expires 2027-03-01.', {
              fineGrained: true,
              expiresAt: '2027-03-01',
            })
          : s('token', 'Paste its access token', 'todo', 'A fine-grained personal access token of the account.'),
        s(
          'ssh-key',
          'Add its SSH key',
          st['ssh-key']!,
          st['ssh-key'] === 'done'
            ? `On @${handle}-bot as “vegan ${handle}”.`
            : connected
              ? `Not on @${handle}-bot yet. Add it, so the employee can push over SSH.`
              : 'Needs a working token, or add the key by hand.',
          {
            publicKey: key.publicKey,
            fingerprint: key.fingerprint,
            title: `vegan ${handle}`,
            keysUrl: 'https://github.com/settings/keys',
          },
        ),
        connected
          ? s(
              'repositories',
              'Give it access to repositories',
              'done',
              'Write on 1 repository, with protected default branches.',
              {
                repositories: [
                  {
                    id: 'example/widgets',
                    path: 'example/widgets',
                    webUrl: 'https://github.com/example/widgets',
                    added: null,
                    role: 'Write',
                    defaultBranch: 'main',
                    protected: true,
                    warnings: [],
                  },
                ],
                notAdded: 1,
              },
            )
          : s('repositories', 'Give it access to repositories', 'todo', 'Needs a working token.'),
        st.webhooks === 'done'
          ? s('webhooks', 'Webhooks', 'done', 'The last event arrived 4 minutes ago.', {
              url: hookUrl('github', id),
              hooks: [{ project: 'example/widgets', status: 'ok', error: null, lastReceivedAt: h.iso() }],
              provisioning: true,
            })
          : s(
              'webhooks',
              'Webhooks',
              'todo',
              'The harness registers them on every GitHub repository of the projects the employee is on. Add a repository as one of its projects.',
              { url: hookUrl('github', id), hooks: [], provisioning: true },
            ),
        routing(
          st.routing!,
          'GitHub',
          `GitHub: issues assigned to @${handle}-bot`,
          'The recommended trigger sends open issues assigned to it to the router context.',
        ),
      ]
    }
    return [
      st['api-key'] === 'done'
        ? s('api-key', 'Paste its API key', 'done', `Signed in as ${handle} in Example Corp.`, {
            viewerId: 'lin-1',
            name: e.data.name,
            organization: 'Example Corp',
          })
        : s('api-key', 'Paste its API key', 'todo', 'A personal API key of the employee’s own Linear member.'),
      st.webhook === 'done'
        ? s('webhook', 'Webhook', 'done', 'The last signed event arrived 2 minutes ago.', { url: hookUrl('linear', id) })
        : s(
            'webhook',
            'Webhook',
            'todo',
            'Create the webhook here (Linear admins), or by hand with the URL below, then paste its signing secret.',
            {
              url: hookUrl('linear', id),
              secretSet: false,
              resourceTypes: ['Issue', 'Comment', 'IssueLabel', 'Reaction'],
            },
          ),
      routing(
        st.routing!,
        'Linear',
        `Linear: issues assigned to ${e.data.name}`,
        'The recommended trigger sends issues assigned to it to the router context.',
      ),
    ]
  }

  const routing = (status: SetupStep['status'], label: string, name: string, recommended: string) =>
    status === 'done'
      ? s('routing', 'Route events to the employee', 'done', `${name} routes ${label} events to it.`, {
          triggers: [{ id: 'trg_mock', name }],
        })
      : s('routing', 'Route events to the employee', 'todo', `No trigger takes ${label} events yet.`, {
          recommended,
        })

  const statusOf = (id: string, name: string): IntegrationSetupStatus => {
    const steps = stepsOf(id, name)
    const st = stageOf(id)[name]!
    const tokenSet = st[TOKEN_OF[name]!] !== 'todo'
    const actions: string[] = []
    const open = (step: string) => st[step] !== 'done'
    if (name === 'slack' && tokenSet && open('routing')) actions.push('add-trigger')
    if (name === 'telegram' && tokenSet) {
      if (open('webhook')) actions.push('register-webhook')
      if (open('routing')) actions.push('add-trigger')
    }
    if (name === 'whatsapp' && tokenSet) {
      if (open('webhook')) actions.push('register-webhook')
      if (open('routing')) actions.push('add-trigger')
    }
    if (name === 'gitlab' && tokenSet) {
      if (open('ssh-key')) actions.push('add-ssh-key')
      actions.push('add-projects')
      actions.push('register-webhooks')
      if (open('routing')) actions.push('add-trigger')
    }
    if (name === 'github' && tokenSet) {
      if (open('ssh-key')) actions.push('add-ssh-key')
      actions.push('add-projects')
      actions.push('register-webhooks')
      if (open('routing')) actions.push('add-trigger')
    }
    if (name === 'linear' && tokenSet) {
      if (open('webhook')) actions.push('create-webhook')
      if (open('routing')) actions.push('add-trigger')
    }
    return {
      name,
      label: LABEL[name]!,
      enabled: true,
      state: !tokenSet
        ? 'not_set_up'
        : steps.every((x) => x.status === 'done' || (x.status === 'todo' && x.data?.optional === true))
          ? 'connected'
          : 'needs_attention',
      steps,
      secrets: SECRETS[name]!.map((f) => ({ ...f, set: /_BASE_URL$/.test(f.name) ? false : tokenSet, global: false })),
      actions,
      checkedAt: h.iso(),
    }
  }

  const all = (id: string): EmployeeIntegrations => {
    employee(id)
    return {
      employeeId: id,
      publicUrl: MOCK_PUBLIC_URL,
      integrations: NAMES.map((n) => statusOf(id, n)),
      checkedAt: h.iso(),
    }
  }

  const result = (id: string, name: string, message: string): Promise<SetupResult> =>
    h.delay({ ok: true, message, integration: statusOf(id, name) })

  const reject = (status: number, code: 'validation' | 'conflict' | 'not_found', message: string) =>
    Promise.reject(new ApiRequestError(status, code, message))

  return {
    async createEmployee(input) {
      // A preset (Start from: HR) fills what the body leaves out, and gives its tool lists.
      const preset = input.preset ? MOCK_PRESETS.find((p) => p.id === input.preset) : undefined
      if (input.preset && !preset) return reject(422, 'validation', `unknown preset ${input.preset}`)
      const body = preset
        ? {
            ...input,
            name: input.name || preset.name,
            role: input.role ?? preset.role,
            description: input.description ?? preset.description,
            personality: input.personality ?? preset.personality,
            instructions: input.instructions ?? preset.instructions,
          }
        : input
      const name = body.name?.trim()
      if (!name) return reject(422, 'validation', 'name is required')
      const handle = (body.handle?.trim() || name)
        .toLowerCase()
        .replace(/^@/, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
      if (!handle) return reject(422, 'validation', 'employee name must contain letters or digits')
      if (h.all<EmployeeData>('employee').some((e) => e.key === handle))
        return reject(409, 'conflict', `an employee named ${handle} already exists`)
      h.db.seq++
      const contactId = mockId('con', `9${h.db.seq}`)
      h.write<ContactData>('contact', contactId, {
        name,
        kind: 'ai',
        ...(body.role ? { role: body.role } : {}),
        ...(body.description ? { bio: body.description } : {}),
        handles: [{ system: 'mp', id: handle }],
      })
      const id = mockId('emp', `9${h.db.seq}`)
      const routerSessionId = mockId('ses', `9${h.db.seq}`)
      const rec = h.write<EmployeeData>('employee', id, {
        name,
        contactId,
        ...(body.personality ? { personality: body.personality } : {}),
        ...(body.model ? { model: body.model } : {}),
        ...(body.instructions ? { instructions: body.instructions } : {}),
        tools: { allow: ['**'], deny: [] },
        ...(preset ? { toolAllow: preset.toolAllow, toolDeny: preset.toolDeny } : {}),
        routerSessionId,
      })
      rec.key = handle
      const channels: Record<string, string> = {}
      for (const ch of h.all<ChannelData>('channel')) if (ch.data.name === 'general') channels.general = ch.id
      const requests = mockId('chn', `9${h.db.seq}`)
      h.write<ChannelData>('channel', requests, {
        name: `requests-${handle}`,
        topic: `Ask ${name} for something: each new message is a request.`,
        members: [{ kind: 'employee', id }],
      } as unknown as ChannelData)
      channels[`requests-${handle}`] = requests
      const triggerId = mockId('trg', `9${h.db.seq}`)
      h.write<TriggerData>('trigger', triggerId, {
        name: `#requests-${handle}: new requests`,
        employeeId: id,
        enabled: true,
        match: { source: 'chat', type: 'message.*', where: { 'payload.channelId': requests } },
        target: { type: 'router' },
      } as unknown as TriggerData)
      return h.delay({ employee: rec, routerSessionId, channels, triggerId })
    },

    employeeSshKey: async (id) => h.delay(keyOf(id)),
    async rotateSshKey(id) {
      const e = employee(id)
      const k = fakeKey(handleOf(e), ++rotations)
      keys.set(id, { ...k, createdAt: h.iso() })
      stageOf(id).gitlab!['ssh-key'] = 'todo'
      stageOf(id).github!['ssh-key'] = 'todo'
      return h.delay({ employeeId: id, publicKey: k.publicKey })
    },

    employeeIntegrations: async (id) => h.delay(all(id)),

    async setIntegrationSecrets(id, name, values) {
      const st = stageOf(id)[name]
      if (!st) return reject(404, 'not_found', `integration ${name} not found`)
      const bad = (msg: string) => reject(422, 'validation', msg)
      if (name === 'slack') {
        const t = values.SLACK_BOT_TOKEN
        if (t !== undefined && !t.startsWith('xoxb-'))
          return bad(
            'That isn’t a bot token: use the Bot User OAuth Token (xoxb-…) from OAuth & Permissions, never a user token.',
          )
        if (t?.includes('bad')) return bad('Slack rejected the bot token (invalid_auth). It was not saved.')
        if (t) st.tokens = st.app = st.channels = 'done'
        return result(id, name, t ? `Connected as @${handleOf(employee(id))} in Example Corp.` : 'Signing secret saved.')
      }
      if (name === 'whatsapp') {
        const number = values.WHATSAPP_PHONE_NUMBER_ID
        if (number !== undefined && !/^\d{5,25}$/.test(number))
          return bad('The Phone number ID is digits only: the ID under the number in Meta’s dashboard, not the number.')
        if (values.WHATSAPP_ACCESS_TOKEN?.includes('bad')) return bad('Meta rejected the access token. Nothing was saved.')
        if (number) st.number = 'done'
        return result(id, name, number ? 'Connected as Example Corp, +1 555 0100.' : 'Saved.')
      }
      if (name === 'telegram') {
        const t = values.TELEGRAM_BOT_TOKEN
        if (t?.includes('bad')) return bad('Telegram rejected the bot token. It was not saved.')
        const w = values.TELEGRAM_WEBHOOK_SECRET
        if (w !== undefined && !/^[A-Za-z0-9_-]{1,256}$/.test(w))
          return bad('The webhook secret token is 1-256 characters of letters, digits, _ and -.')
        if (t) st.bot = 'done'
        return result(
          id,
          name,
          t
            ? `Connected as @${handleOf(employee(id)).replace(/-/g, '_')}_bot.`
            : 'Webhook secret saved. Register the webhook again to use it.',
        )
      }
      if (name === 'gitlab') {
        const t = values.GITLAB_TOKEN
        if (t?.includes('bad')) return bad('GitLab rejected the token (401). It was not saved.')
        if (t?.includes('read')) return bad('The token needs the api scope (it has read_api). It was not saved.')
        if (t) {
          st.account = st.token = 'done'
          st.projects = 'done'
        }
        return result(id, name, t ? `Connected as @${handleOf(employee(id))}.` : 'Instance URL saved.')
      }
      if (name === 'github') {
        const t = values.GITHUB_TOKEN
        if (t?.includes('bad')) return bad('GitHub rejected the token (401). It was not saved.')
        if (t) st.account = st.token = st.repositories = 'done'
        return result(id, name, t ? `Connected as @${handleOf(employee(id))}-bot.` : 'Instance URL saved.')
      }
      const k = values.LINEAR_API_KEY
      if (k?.includes('bad')) return bad('Linear rejected the API key. It was not saved.')
      if (k) st['api-key'] = 'done'
      if (values.LINEAR_WEBHOOK_SECRET) st.webhook = 'todo'
      return result(id, name, k ? `Connected as ${handleOf(employee(id))}.` : 'Signing secret saved.')
    },

    async integrationAction(id, name, action, input) {
      const st = stageOf(id)[name]
      if (!st) return reject(404, 'not_found', `integration ${name} not found`)
      if (action === 'add-trigger') {
        const was = st.routing
        st.routing = 'done'
        return result(
          id,
          name,
          was === 'done' ? 'Already routed.' : `Added the trigger: ${LABEL[name]} events now go to the router context.`,
        )
      }
      if (name === 'gitlab' && action === 'add-ssh-key') {
        if (id === EMP.support)
          return reject(
            409,
            'conflict',
            'GitLab says this key is already in use on another account. Remove it there (or rotate this employee’s key), then add it again.',
          )
        const was = st['ssh-key']
        st['ssh-key'] = 'done'
        const handle = handleOf(employee(id))
        return result(
          id,
          name,
          was === 'done' ? `The key is already on @${handle}.` : `Added the key to @${handle} as “vegan ${handle}”.`,
        )
      }
      if (name === 'gitlab' && action === 'add-projects') {
        const ids = input?.projects
        if (!Array.isArray(ids) || !ids.length) return reject(422, 'validation', 'Pick the GitLab projects to add.')
        return result(id, name, addGitlabProjects(id, ids))
      }
      if (name === 'gitlab' && action === 'register-webhooks') {
        st.webhooks = 'done'
        return result(id, name, 'Webhooks are in place on 2 projects.')
      }
      if (name === 'github' && action === 'add-ssh-key') {
        const was = st['ssh-key']
        st['ssh-key'] = 'done'
        const handle = handleOf(employee(id))
        return result(
          id,
          name,
          was === 'done' ? `The key is already on @${handle}-bot.` : `Added the key to @${handle}-bot as “vegan ${handle}”.`,
        )
      }
      if (name === 'github' && action === 'add-projects') {
        const names = input?.projects
        if (!Array.isArray(names) || !names.length)
          return reject(422, 'validation', 'Pick the GitHub repositories to add, as owner/name.')
        return result(id, name, `Added ${names.length} project${names.length === 1 ? '' : 's'}: ${names.join(', ')}.`)
      }
      if (name === 'github' && action === 'register-webhooks') {
        st.webhooks = 'done'
        return result(id, name, 'Webhooks are in place on 1 repository.')
      }
      if (name === 'telegram' && action === 'register-webhook') {
        st.webhook = 'done'
        return result(
          id,
          name,
          `Registered the webhook at ${hookUrl('telegram', id)} with a new secret token, saved for this employee.`,
        )
      }
      if (name === 'whatsapp' && action === 'register-webhook') {
        st.webhook = 'done'
        return result(id, name, `Meta now sends this number’s messages to ${hookUrl('whatsapp', id)}.`)
      }
      if (name === 'linear' && action === 'create-webhook') {
        st.webhook = 'done'
        return result(id, name, 'Registered the webhook; its signing secret is saved.')
      }
      return reject(404, 'not_found', `${LABEL[name]} action ${action} not found`)
    },

    async slackManifest(id) {
      const e = employee(id)
      const manifest = slackManifestOf(e.data.name, handleOf(e), hookUrl('slack', id))
      return h.delay({
        manifest,
        createUrl: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`,
        requestUrl: hookUrl('slack', id),
        interactivityUrl: `${hookUrl('slack', id)}/interactive`,
      })
    },

    async gitlabProjects(id, q = {}) {
      const st = stageOf(id).gitlab!
      if (st.token === 'todo') return reject(422, 'validation', 'Paste the account’s token first.')
      const warn = st.projects === 'warning'
      return h.delay(
        mockGitlabPage(
          GITLAB_PROJECTS,
          q,
          (g) => addedOf(id, g),
          (g) => (warn && g.id === 3 ? 40 : (g.level ?? 30)),
        ),
      )
    },

    async gitlabProjectProtection(id, projectId) {
      employee(id)
      return h.delay(mockGitlabProtection(GITLAB_PROJECTS, projectId))
    },

    async integrationsStatus() {
      const TOKEN: Record<string, string> = {
        slack: 'SLACK_BOT_TOKEN',
        telegram: 'TELEGRAM_BOT_TOKEN',
        whatsapp: 'WHATSAPP_PHONE_NUMBER_ID',
        gitlab: 'GITLAB_TOKEN',
        github: 'GITHUB_TOKEN',
        linear: 'LINEAR_API_KEY',
      }
      const HOOK: Record<string, string> = {
        slack: 'SLACK_SIGNING_SECRET',
        telegram: 'TELEGRAM_WEBHOOK_SECRET',
        whatsapp: 'WHATSAPP_APP_SECRET',
        gitlab: 'GITLAB_WEBHOOK_SECRET',
        github: 'GITHUB_WEBHOOK_SECRET',
        linear: 'LINEAR_WEBHOOK_SECRET',
      }
      const hasSecret = (name: string, id: string) =>
        h.db.secrets.some(
          (x) => x.name === name && (x.scope.type === 'global' || (x.scope.type === 'employee' && x.scope.id === id)),
        )
      const hooks = h.all<{
        employeeId: string
        gitlabProject: string
        status: 'ok' | 'error'
        error?: string
        lastAttemptAt: string
      }>('gitlab_hook')
      const employees = h.all<EmployeeData>('employee').map((e) => {
        const st = stageOf(e.id)
        return {
          id: e.id,
          name: e.data.name,
          integrations: Object.fromEntries(
            NAMES.map((n) => [
              n,
              {
                token: st[n]![TOKEN_OF[n]!] !== 'todo' || hasSecret(TOKEN[n]!, e.id),
                webhookSecret:
                  hasSecret(HOOK[n]!, e.id) ||
                  (n === 'slack' ? st.slack!.events === 'done' : st[n]!.webhook === 'done' || st[n]!.webhooks === 'done'),
              },
            ]),
          ),
          gitlabHooks: hooks
            .filter((x) => x.data.employeeId === e.id)
            .map((x) => ({
              gitlabProject: x.data.gitlabProject,
              projectIds: [],
              status: x.data.status,
              lastAttemptAt: x.data.lastAttemptAt,
              ...(x.data.error ? { error: x.data.error } : {}),
            })),
        }
      })
      return h.delay({
        enabled: ['slack', 'linear', 'gitlab', 'github', 'telegram', 'whatsapp'],
        gitlabHooks: { enabled: true, provisioningToken: true, lastRunAt: h.iso() },
        githubHooks: { enabled: true, provisioningToken: false, lastRunAt: h.iso() },
        employees,
      } satisfies IntegrationsOverview)
    },

    setupChecklist: async () => h.delay(checklist()),
    async setSetupChecklist(body) {
      setupDismissed = body.dismissed
      return h.delay(checklist())
    },
  }

  /** The first-run checklist, from the mock's state like the server's from its own (src/setup-checklist.ts). */
  function checklist(): SetupChecklist {
    const employees = h.all<EmployeeData>('employee')
    const first = employees[0]
    const connected = employees.flatMap((e) => NAMES.filter((n) => stageOf(e.id)[n]![TOKEN_OF[n]!] !== 'todo'))
    const people = h.all<{ kind?: string }>('contact').filter((c) => c.data.kind === 'person').length
    const limits = h.all('limit').length
    const fromPeople = h.all<{ author?: { type?: string } }>('message').some((m) => m.data.author?.type === 'person')
    const steps: SetupChecklistStep[] = [
      {
        id: 'employee',
        title: 'Create an employee',
        detail: employees.length
          ? `${employees.length} employees ready.`
          : 'An AI employee with its own name, handle and accounts.',
        done: employees.length > 0,
        href: '/settings/employees',
      },
      {
        id: 'integrations',
        title: 'Connect Slack, GitLab, Linear or GitHub',
        detail: connected.length
          ? `Connected: ${[...new Set(connected)].map((n) => LABEL[n] ?? n).join(', ')}.`
          : 'The guided setup on the employee’s page checks every step.',
        done: connected.length > 0,
        href: first ? `/employees/${first.id}?setup=slack` : '/settings/integrations',
      },
      {
        id: 'people',
        title: 'Add people',
        detail: people > 1 ? 'Others can sign in and talk to the employees.' : 'Add the people who work with the employees.',
        done: people > 1,
        href: '/contacts',
      },
      {
        id: 'limits',
        title: 'Set limits and pricing',
        detail: limits
          ? 'Budgets are set and the model has a price.'
          : 'No daily budget or cap yet: one keeps a runaway run cheap.',
        done: limits > 0,
        href: limits ? '/settings/pricing' : '/settings/limits',
      },
      {
        id: 'message',
        title: 'Send a first message',
        detail: fromPeople ? 'The employees have heard from people.' : 'Say hello in chat, or tag the employee in Slack.',
        done: fromPeople,
        href: '/chat',
      },
    ]
    const done = steps.filter((s) => s.done).length
    return { steps, done, total: steps.length, complete: done === steps.length, dismissed: setupDismissed }
  }
}

function slackManifestOf(name: string, handle: string, requestUrl: string): Json {
  return {
    display_information: { name, description: `${name}, an AI employee (vegan)`, background_color: '#1f2937' },
    features: { bot_user: { display_name: handle, always_online: true } },
    oauth_config: { scopes: { bot: SCOPES.split(', ') } },
    settings: { event_subscriptions: { request_url: requestUrl, bot_events: ['app_mention', 'message.channels', 'message.im'] } },
  }
}
