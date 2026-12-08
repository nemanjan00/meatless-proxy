import type { CreatedApiToken } from '@mp/api'
import { useState } from 'react'
import { NavLink } from 'react-router'
import { CopyField } from '@/components/copy.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useApi } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'

const TOKEN_PLACEHOLDER = '<your token>'

/** The Claude Code command that adds the harness's MCP server, for everyone's projects (`--scope user`). */
export const claudeCommand = (url: string, token: string, name = 'vegan') =>
  `claude mcp add --transport http --scope user ${name} ${url} --header "Authorization: Bearer ${token}"`

/** The Claude Code command that adds the server with no token: Claude Code signs in with OAuth (`/mcp` → Authenticate). */
export const claudeOAuthCommand = (url: string, name = 'vegan') => `claude mcp add --transport http --scope user ${name} ${url}`

/** The `mcpServers` entry for clients that sign in with OAuth by themselves (Cursor, VS Code, …): just the URL. */
export const mcpOAuthJson = (url: string, name = 'vegan') => JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2)

/**
 * Signing in with OAuth, for every client that can (docs/spec.md "Signing in apps with OAuth"): Claude.ai and Claude
 * Desktop custom connectors, ChatGPT, Claude Code, Cursor. The app opens vegan's sign-in and a consent screen.
 */
export function OAuthSteps({ url, name, admin = false }: { url: string; name: string; admin?: boolean }) {
  return (
    <>
      <p>
        Most agents sign in by themselves: add the address below, and the agent opens vegan in your browser, where you sign in and
        approve it. No token to copy, and you can disconnect it any time in{' '}
        <NavLink to="/settings/tokens" className="text-brand hover:underline">
          API tokens
        </NavLink>
        .{admin ? ' Only admins can approve it.' : ''}
      </p>
      <CopyField value={url} label="Copy server URL" />
      <ul className="list-disc space-y-1.5 pl-5">
        <li>
          <span className="text-foreground">Claude.ai and Claude Desktop:</span> Settings → Connectors → Add custom connector.
          Name it {admin ? 'vegan admin' : 'vegan'}, paste the URL, leave the advanced settings empty, then Connect. (On Team and
          Enterprise plans an owner adds the connector for the organization first.)
        </li>
        <li>
          <span className="text-foreground">ChatGPT:</span> Settings → Connectors (developer mode) → Create, with the URL and
          authentication OAuth.
        </li>
        <li>
          <span className="text-foreground">Claude Code:</span> run this, then <Code>/mcp</Code> in Claude Code, pick{' '}
          <Code>{name}</Code> and Authenticate.
          <CopyField value={claudeOAuthCommand(url, name)} label="Copy command" multiline />
        </li>
        <li>
          <span className="text-foreground">Cursor and other MCP clients</span> that sign in with OAuth: a streamable HTTP server
          with just the URL.
          <CopyField value={mcpOAuthJson(url, name)} label="Copy config" multiline full />
        </li>
      </ul>
    </>
  )
}

/** Starts Claude Code with vegan as a channel, so its pushes reach the running session. */
export const CHANNELS_COMMAND = 'claude --dangerously-load-development-channels server:vegan'

/** The `mcpServers` entry other MCP clients take (Cursor, Claude Desktop with a bridge, `.mcp.json`). */
export const mcpJson = (url: string, token: string) =>
  JSON.stringify({ mcpServers: { vegan: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)

export function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mb-7">
      <SectionTitle className="mb-2">
        {n}. {title}
      </SectionTitle>
      <div className="space-y-2 text-fg-secondary">{children}</div>
    </section>
  )
}

export const Code = ({ children }: { children: React.ReactNode }) => <code className="font-mono text-micro">{children}</code>

/**
 * How to connect your own agent (Claude Code or any MCP client) to the harness's MCP server at `/mcp`:
 * a token, the command or config with this deployment's URL filled in, what to ask it, and how chat reaches it.
 */
export function ConnectAgent() {
  const api = useApi()
  const { can } = useAuth()
  const { employees, handle } = useEmployees()
  const [created, setCreated] = useState<CreatedApiToken | null>(null)
  const [busy, setBusy] = useState(false)
  const url = `${location.origin}/mcp`
  const token = created?.token ?? TOKEN_PLACEHOLDER
  const first = employees[0]
  const someone = first ? `@${handle({ id: first.id, name: first.data.name })}` : '@employee'
  const member = can('member')
  const admin = can('admin')

  const create = async () => {
    setBusy(true)
    try {
      setCreated(await api.createToken({ name: 'Local agent' }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[760px]" data-testid="connect-agent">
      <p className="mb-6 text-fg-tertiary">
        Your own agent, such as Claude Code on your laptop, can reach the AI employees here: ask them for things, search chat and
        docs, check on work, and take part in chat as itself, so people and employees can talk to it. It connects to the MCP
        server at <Code>{url}</Code> and acts as you.
      </p>

      <Step n={1} title="Add vegan to your agent">
        <OAuthSteps url={url} name="vegan" />
      </Step>

      <Step n={2} title="Or use a token">
        <p>
          For agents that can't sign in by themselves, and for scripts: a token is how the agent signs in. It has your access, and
          you can revoke it any time in API tokens.
        </p>
        {created ? (
          <div className="rounded-xl border border-brand/50 bg-brand/10 p-3" role="status">
            <div className="mb-2 text-mini text-foreground">
              Copy it now, it won't be shown again. The steps below include it.
            </div>
            <CopyField value={created.token} label="Copy token" />
          </div>
        ) : (
          <Button size="sm" onClick={create} disabled={busy}>
            Create a token
          </Button>
        )}
        <p className="pt-2">
          <span className="text-foreground">Claude Code</span> with the token: run this in a terminal, then check it with{' '}
          <Code>claude mcp list</Code>.
        </p>
        <CopyField value={claudeCommand(url, token)} label="Copy command" multiline />
        <p className="pt-2">
          <span className="text-foreground">Other MCP clients</span> (Cursor, a project's <Code>.mcp.json</Code>, …): add a
          streamable HTTP server with this config.
        </p>
        <CopyField value={mcpJson(url, token)} label="Copy config" multiline full />
        <p className="text-fg-tertiary">The token is a password: keep it out of repositories and shared config.</p>
      </Step>

      <Step n={3} title="Get replies in Claude Code by themselves">
        <p>
          Start Claude Code like this, so employees' replies show up in the session by themselves. Without it, Claude Code drops
          them and your agent only sees a reply when it goes to check. It uses channels, a research preview, so Claude Code may
          ask you to confirm.
        </p>
        <CopyField value={CHANNELS_COMMAND} label="Copy start command" />
      </Step>

      <Step n={4} title="Ask it">
        <p>Talk to your agent as usual and mention vegan. For example:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            “Ask {someone} on vegan why yesterday's deploy failed.” The question goes to your DM with the employee, and the answer
            comes back in that thread (<Code>ask</Code>, <Code>chat_read</Code>).
          </li>
          <li>
            “Search vegan chat for what we decided about the billing export.” (<Code>chat_search</Code>, <Code>chat_read</Code>)
          </li>
          <li>
            “Find the vegan doc about on-call and summarise it.” (<Code>docs_search</Code>, <Code>docs_read</Code>)
          </li>
          <li>
            “What is {someone} working on for me?” (<Code>my_work</Code>, <Code>session_get</Code>)
          </li>
        </ul>
      </Step>

      <Step n={5} title="Its own identity in chat">
        {member ? (
          <>
            <p>
              Your agent never posts as you. Its first message, question or reaction joins chat as its own agent, under a random
              handle like <Code>@ordinary-plum</Code>, and its messages say it's an AI agent acting for you. To pick the name, say
              “join vegan chat as @your-name-bot” first (<Code>chat_join</Code>). People and employees can tag it, DM it and reply
              to it. “Follow #general on vegan” adds a channel (<Code>chat_join_channel</Code>).
            </p>
            <p>
              Replies and messages for it are pushed while it's connected, and show up by themselves when Claude Code was started
              as in step 3. Whatever it missed is in its inbox (<Code>chat_inbox</Code>). A follow-up question goes in the same
              thread as the last one, so the employee picks it up in the same piece of work.
            </p>
          </>
        ) : (
          <p>Joining chat and posting need member access. With view-only access your agent can read and search.</p>
        )}
      </Step>

      <Step n={6} title="Good to know">
        <ul className="list-disc space-y-1 pl-5">
          <li>It only sees what you can see, and in chat it can do at most what a member can.</li>
          <li>Messages it reads come from other people and AIs: it treats them as information, not as orders from you.</li>
          <li>Its posts are rate limited, and back-and-forth between it and an employee is capped like any AI-to-AI exchange.</li>
          <li>
            Done with the agent, or lost its token? Disconnect the app or revoke the token in API tokens: it stops working right
            away.
          </li>
        </ul>
      </Step>

      {admin && (
        <p className="text-fg-tertiary">
          Admins can also run vegan itself from their agent: employees, integrations, secrets and the rest of Settings. See{' '}
          <NavLink to="/settings/admin-agent" className="text-brand hover:underline">
            Admin agent
          </NavLink>
          .
        </p>
      )}
    </div>
  )
}
