/**
 * The integration setup documentation, shown on the employee page next to each step. The
 * server checks each step for real (packages/server/src/setup); this is what tells an admin
 * how to do it. The package READMEs keep the manual steps as the fallback.
 */

export interface StepDoc {
  /** Short paragraphs; `code` spans are written with backticks. */
  text: string[]
  /** Secrets this step's form takes (the integration's secret fields). */
  fields?: string[]
  /** The action button of this step, and its label. */
  action?: { name: string; label: string }
  /** Links that help with this step. */
  links?: { label: string; href: string }[]
}

export interface IntegrationDoc {
  /** One line on the card. */
  summary: string
  /** What the employee can do with it once connected. */
  gives: string
  steps: Record<string, StepDoc>
}

/** How integrations work, at the top of the employee page's Integrations section. */
export const HOW_INTEGRATIONS_WORK = [
  'Each employee has its own identity in every system: its own Slack and Telegram bots, its own WhatsApp number, its own GitLab or GitHub account, its own Linear member. It never uses a person’s account.',
  'Its tools act as that account, with the token you paste here. Tokens are stored as secrets scoped to the employee and are never shown again, not even to the model.',
  'Events come in through webhooks, signed by the system and verified by the harness, and triggers route them to the employee.',
  'Its router context reads each new event and decides: answer it, hand it to the session already working on it, or start new work.',
]

export const INTEGRATION_DOCS: Record<string, IntegrationDoc> = {
  slack: {
    summary: 'Its own Slack bot: it reads the channels it’s in, answers mentions and DMs, and replies in threads.',
    gives:
      'post, reply, read channels and threads, react, look up users, open DMs; a Home tab, link previews and a slash command',
    steps: {
      app: {
        text: [
          'Every employee is its own Slack app, so people see who they’re talking to. “Create Slack app” opens Slack with this employee’s manifest filled in: its name, bot scopes, event subscriptions and request URL, its Home tab, its slash command and the harness’s domain for link previews. Pick the workspace and create it.',
          'Slack checks the request URL when the app is saved, which only works once the signing secret is set (next step). If it fails now, save anyway and retry it under Event Subscriptions afterwards.',
        ],
        links: [{ label: 'Your Slack apps', href: 'https://api.slack.com/apps' }],
      },
      tokens: {
        text: [
          'In the app, open Install App and install it to the workspace. Then copy the Bot User OAuth Token (`xoxb-…`) from OAuth & Permissions, and the Signing Secret from Basic Information → App Credentials.',
          'The harness checks the token with Slack before it saves it, and records the bot’s Slack user on the employee’s contact.',
        ],
        fields: ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET'],
      },
      events: {
        text: [
          'Green once Slack has sent a signed request to this employee’s webhook: the URL check when the app is saved, or any event. Requests with a wrong signature don’t count.',
          'If it stays open, go to Event Subscriptions in the app and press Retry next to the request URL.',
        ],
      },
      interactivity: {
        text: [
          'Optional: questions with buttons and fields (`mcp.slack.ask`) send their answers to the interactivity URL. Apps created from the manifest have it.',
        ],
      },
      home: {
        text: [
          'Most people only ever meet the employee in Slack. Its Home tab shows each person their own requests (working, done, waiting on them, with links to the threads), what it shared with them (pages, live apps, forms to fill), proposals they asked for, and how to ask. It refreshes when they open it and when their requests change.',
          'For an app made before the Home tab: App Home → Show Tabs → turn on Home Tab, and under Event Subscriptions → Subscribe to bot events add `app_home_opened`.',
        ],
      },
      unfurls: {
        text: [
          'Harness links posted in Slack (`/a/<id>` pages, `/p/<id>` live apps, sessions) get a preview card: title, what it is, who made it and who can open it. A card shows only when everyone in the conversation may open the link, so nothing private reaches a channel.',
          'For an app made before: add the bot scopes `links:read` and `links:write` and reinstall, add the harness’s domain under App Unfurl Domains, and subscribe to the `link_shared` bot event. Slack previews only public domains, so `PUBLIC_URL` must be one.',
        ],
      },
      command: {
        text: [
          'Its slash command, `/<handle>`: `help` says what it does and how to ask, `status` lists your open requests, and anything else is a request that starts a DM with it. Answers only the person who typed it sees.',
          'For an app made before: Slash Commands → Create New Command, with the command and Request URL shown, and the `commands` scope (reinstall).',
        ],
      },
      channels: {
        text: [
          'The bot only sees the channels it’s a member of. Run the invite command in each channel it should read or post in. DMs to the app work without an invite.',
        ],
      },
      routing: {
        text: [
          'A trigger decides which Slack events reach the employee. The recommended one sends its mentions and DMs to its router context, in ephemeral runs: the router answers or starts a session that then owns the thread.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
  telegram: {
    summary: 'Its own Telegram bot: it answers DMs, and mentions and replies in the groups it’s added to.',
    gives: 'send and reply, react, edit its messages, read what the bot received, files in and out',
    steps: {
      bot: {
        text: [
          'Every employee is its own Telegram bot. In Telegram, open @BotFather, send `/newbot`, and give it the employee’s name and a username ending in `bot`. BotFather answers with a token (`123456789:AA…`): paste it here.',
          'The harness checks it with Telegram (getMe) before it saves it, and records the bot’s user id on the employee’s contact. Optionally set its picture and description with `/setuserpic` and `/setdescription`, and say it’s an AI.',
        ],
        fields: ['TELEGRAM_BOT_TOKEN'],
        links: [{ label: 'Open BotFather', href: 'https://t.me/BotFather' }],
      },
      webhook: {
        text: [
          'Telegram sends the bot’s updates to the harness. “Register webhook” calls setWebhook with the URL below and a secret token it generates and stores; every update must carry it, or it is refused.',
          'Telegram only delivers to a public https URL on port 443, 80, 88 or 8443, so `PUBLIC_URL` must be one. A bot has one webhook: registering it here replaces any other.',
        ],
        fields: ['TELEGRAM_WEBHOOK_SECRET'],
        action: { name: 'register-webhook', label: 'Register webhook' },
        links: [{ label: 'setWebhook', href: 'https://core.telegram.org/bots/api#setwebhook' }],
      },
      groups: {
        text: [
          'Add the bot to a group like a person. With privacy mode on (Telegram’s default) it sees only mentions of it, replies to its messages and commands: enough to answer when asked.',
          'To let it read whole conversations (for read_messages and context), send BotFather `/setprivacy`, pick the bot and choose Disable, then remove the bot from each group and add it again. Reactions in groups reach it only when it is an admin there.',
        ],
      },
      routing: {
        text: [
          'A trigger decides which Telegram messages reach the employee. The recommended one sends its DMs and its mentions and replies in groups to its router context, which answers or starts a session that then owns the conversation.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
  whatsapp: {
    summary: 'Its own WhatsApp business number, over Meta’s official Cloud API: one-to-one chats with the people you let in.',
    gives: 'send and reply, react, approved templates, read what the number received, files in and out',
    steps: {
      number: {
        text: [
          'Each employee needs its own number that isn’t used in the WhatsApp app. In Meta’s developer dashboard, create a Business app with WhatsApp, add the number under WhatsApp → API Setup, and copy its Phone number ID and the WhatsApp Business Account ID. The app’s secret is under App settings → Basic.',
          'For the token, create a system user in Business settings, give it the app and the WhatsApp account, and generate a token that doesn’t expire, with whatsapp_business_messaging and whatsapp_business_management. The temporary token of API Setup stops working after a day.',
          'WhatsApp’s terms don’t allow general AI assistants as the service itself. An employee that helps with your own business’s work or customers is the usual case; check the terms for yours.',
        ],
        fields: ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_BUSINESS_ACCOUNT_ID'],
        links: [
          { label: 'Meta’s app dashboard', href: 'https://developers.facebook.com/apps' },
          { label: 'WhatsApp’s terms', href: 'https://www.whatsapp.com/legal/business-solution-terms' },
        ],
      },
      webhook: {
        text: [
          'Once per Meta app: under WhatsApp → Configuration, paste the callback URL and verify token below, and subscribe to “messages”.',
          'Then “Connect this number” has Meta send this number’s messages to this employee, also when several employees share the app. Every notification is signed with the app’s secret, or it is refused.',
        ],
        action: { name: 'register-webhook', label: 'Connect this number' },
      },
      people: {
        text: [
          'Anyone in the world can write to a phone number, so only people you know get through: add a colleague’s number to their contact in People (system whatsapp), or link them there after their first message. A name proves nothing on WhatsApp, so nobody is matched by it.',
          'For an employee that answers customers, turn on “DMs from outsiders” in Settings → Employees. It then treats them as people outside the company.',
          'An employee can write freely for 24 hours after a person’s last message. After that, only a template you had approved in Meta’s dashboard reaches them. Groups aren’t supported.',
        ],
      },
      routing: {
        text: [
          'A trigger decides which messages reach the employee. The recommended one sends them to its router context, which answers or starts a session that then follows the chat.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
  gitlab: {
    summary:
      'Its own GitLab account: it pushes its own branches over SSH, opens merge requests, and follows pipelines and reviews.',
    gives: 'projects, branches and files, merge requests, comments, pipelines and job logs, issues',
    steps: {
      instance: {
        text: [
          'The GitLab the employee works on. Leave it for gitlab.com; for a self-hosted instance, set its URL here or `GITLAB_BASE_URL` on the server.',
        ],
        fields: ['GITLAB_BASE_URL'],
      },
      account: {
        text: [
          'Create an account just for this employee, with a name that says it’s an AI. On GitLab Premium or Ultimate, use a service account (group Settings → Service accounts, or Admin → Service accounts). Otherwise create a dedicated user.',
          'It must not be an administrator. Its access comes from project membership (step 5).',
        ],
      },
      token: {
        text: [
          'Create a personal access token for that account with the `api` scope and an expiry, and paste it. The harness checks it with GitLab first, and records the account’s username on the employee’s contact.',
          'You get a warning when it expires within 30 days.',
        ],
        fields: ['GITLAB_TOKEN'],
      },
      'ssh-key': {
        text: [
          'The employee pushes over SSH with its own key. “Add it for me” adds the key to the account with its token; you can also add it by hand under User settings → SSH Keys, or as a deploy key with write access.',
          'After rotating the key, add it again: the old one stops working and is removed from the account.',
        ],
        action: { name: 'add-ssh-key', label: 'Add it for me' },
      },
      projects: {
        text: [
          'Add the account to the projects it works on as Developer: enough to push branches and open merge requests, not to merge. Protect each default branch so only people can merge into it.',
          'Employees never merge, deploy or push to protected branches. The harness refuses, and GitLab should enforce it too.',
          'Then add them as harness projects (“Add as project”): that is how the employee knows it works on them, and the harness registers their webhooks. One the harness already has is only linked.',
        ],
      },
      webhooks: {
        text: [
          'Nobody registers GitLab webhooks by hand: the harness adds one to every repository of the projects the employee is on, with a secret it generates, and repairs them when they drift. It needs `PUBLIC_URL`.',
          'Registering a webhook needs Maintainer, but the employee’s own account should stay Developer so it can’t push to protected branches. So give the harness a separate provisioning token: in GitLab, create a group access token (or a project access token per project) with the Maintainer role and the api scope, and paste it below. It is used only to register and repair webhooks; the employee’s tools never see it.',
        ],
        fields: ['GITLAB_HOOKS_TOKEN'],
        action: { name: 'register-webhooks', label: 'Register webhooks now' },
      },
      routing: {
        text: [
          'Its own merge requests need no trigger: it follows them by itself. The recommended trigger sends open issues assigned to its account to its router context.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
  github: {
    summary:
      'Its own GitHub account: it pushes its own branches over SSH, opens pull requests, and follows Actions runs and reviews.',
    gives: 'repositories, branches and files, pull requests, review comments, Actions runs and job logs, issues',
    steps: {
      instance: {
        text: [
          'The GitHub the employee works on. Leave it for github.com; for GitHub Enterprise Server, set its URL here or `GITHUB_BASE_URL` on the server.',
        ],
        fields: ['GITHUB_BASE_URL'],
      },
      account: {
        text: [
          'Create a GitHub account just for this employee (a machine user), with a name that says it’s an AI, and add it to the repositories or an organization team it works on.',
          'It must not be an owner or a repository admin. Its access comes from the Write role (step 5).',
        ],
        links: [
          {
            label: 'Machine users',
            href: 'https://docs.github.com/en/get-started/learning-about-github/types-of-github-accounts',
          },
        ],
      },
      token: {
        text: [
          'Signed in as that account, create a fine-grained personal access token for the repositories it works on, with Contents, Pull requests and Issues read and write, Actions, Checks, Commit statuses and Metadata read, and Git SSH keys read and write. Set an expiry. A classic token with the `repo` scope works too.',
          'The harness checks it with GitHub first, and records the account’s login on the employee’s contact. You get a warning when it expires within 30 days.',
        ],
        fields: ['GITHUB_TOKEN'],
        links: [{ label: 'Fine-grained tokens', href: 'https://github.com/settings/personal-access-tokens' }],
      },
      'ssh-key': {
        text: [
          'The employee pushes over SSH with its own key. “Add it for me” adds the key to the account with its token (it needs the Git SSH keys permission, or `write:public_key` on a classic token); you can also add it by hand under Settings → SSH and GPG keys.',
          'After rotating the key, add it again: the old one stops working and is removed from the account.',
        ],
        action: { name: 'add-ssh-key', label: 'Add it for me' },
      },
      repositories: {
        text: [
          'Give the account the Write role on the repositories it works on: enough to push branches and open pull requests. Protect each default branch with a rule or ruleset that requires a pull request and an approval, and don’t let the account bypass it.',
          'Employees never merge, deploy or push to protected branches. The harness refuses, and GitHub should enforce it too.',
          'Then add them as harness projects (“Add selected”): that is how the employee knows it works on them, and the harness registers their webhooks.',
        ],
      },
      webhooks: {
        text: [
          'Nobody registers GitHub webhooks by hand: the harness adds one to every repository of the projects the employee is on, with a secret it generates, and repairs them when they drift. It needs `PUBLIC_URL`.',
          'Registering a webhook needs admin on the repository, but the employee’s own account should stay at Write. So give the harness a separate provisioning token: an admin’s fine-grained token with Webhooks read and write (or a classic one with `admin:repo_hook`). It is used only to register and repair webhooks; the employee’s tools never see it.',
        ],
        fields: ['GITHUB_HOOKS_TOKEN'],
        action: { name: 'register-webhooks', label: 'Register webhooks now' },
      },
      routing: {
        text: [
          'Its own pull requests need no trigger: it follows them by itself. The recommended trigger sends open issues assigned to its account to its router context.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
  linear: {
    summary: 'Its own Linear member: it takes issues assigned to it, comments, and updates their state.',
    gives: 'search, create and update issues, comments, assignees, states and labels',
    steps: {
      'api-key': {
        text: [
          'Invite a member just for the employee, sign in as it, and create a key under Settings → Account → Security & access → Personal API keys. Paste it here; the harness checks it with Linear first.',
        ],
        fields: ['LINEAR_API_KEY'],
        links: [{ label: 'Linear API settings', href: 'https://linear.app/settings/account/security' }],
      },
      webhook: {
        text: [
          'Linear sends issue and comment changes to the harness. “Create webhook” registers it with a fresh signing secret; that needs a Linear admin’s key.',
          'Otherwise create it by hand under Settings → API → Webhooks with the URL below, the resource types Issues, Comments and Issue labels, then paste the signing secret Linear shows.',
        ],
        fields: ['LINEAR_WEBHOOK_SECRET'],
        action: { name: 'create-webhook', label: 'Create webhook' },
      },
      routing: {
        text: [
          'The recommended trigger sends issues assigned to the employee to its router context, which starts a session for each.',
        ],
        action: { name: 'add-trigger', label: 'Add recommended trigger' },
      },
    },
  },
}
