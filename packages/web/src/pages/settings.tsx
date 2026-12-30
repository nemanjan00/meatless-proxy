import type { Access, ApiRecord, ContactData, CreatedApiToken, EmployeeData } from '@mp/api'
import {
  Bell,
  Bot,
  CircleDollarSign,
  CirclePause,
  CirclePlay,
  Copy,
  ExternalLink,
  Gauge,
  KeyRound,
  Link2,
  Plug,
  Power,
  Search,
  Server,
  Settings,
  Share2,
  ShieldCheck,
  Ticket,
  ToggleRight,
  Unplug,
  UserCog,
  Users,
} from 'lucide-react'
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react'
import { Navigate, NavLink, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AdminAgent } from '@/components/admin-agent.tsx'
import { CardRow } from '@/components/card-row.tsx'
import { ConnectAgent } from '@/components/connect-agent.tsx'
import { EmptyState, LoadingRows } from '@/components/empty.tsx'
import { FeatureSettings } from '@/components/feature-settings.tsx'
import { FormSelect } from '@/components/form-select.tsx'
import { usePauseAll } from '@/components/kill-switch.tsx'
import { LimitsSettings } from '@/components/limits-settings.tsx'
import { McpServers } from '@/components/mcp-servers.tsx'
import { ModelPicker } from '@/components/model-picker.tsx'
import { NetworkSetting } from '@/components/network-setting.tsx'
import { NewEmployeeButton } from '@/components/new-employee-dialog.tsx'
import { NotificationSettings } from '@/components/notification-settings.tsx'
import { Page } from '@/components/page.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { SharesSettings } from '@/components/preview-shares.tsx'
import { PricingSettings } from '@/components/pricing-settings.tsx'
import { RowActions } from '@/components/row-actions.tsx'
import { SecretsSettings } from '@/components/secrets-settings.tsx'
import { SettingsCard, SettingsNote, SettingsRow, SettingsSection } from '@/components/settings-ui.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { WatchedChannels, cleanWatch } from '@/components/watched-channels.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useApi, useLiveReload, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { agoPhrase, formatDateTime, pluralize } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'
import { ProposalsLink } from '@/pages/proposals.tsx'

/**
 * Settings sections; `admin` ones are hidden from everyone else (the server refuses them anyway). `description` is
 * the line under the section's title, for sections whose content doesn't open with its own.
 */
const SECTIONS = [
  {
    key: 'employees',
    label: 'Employees',
    icon: Users,
    admin: true,
    group: 'Employees',
    description: 'Who each employee is, how it behaves in Slack, its model and the tools it may use.',
  },
  {
    key: 'integrations',
    label: 'Integrations',
    icon: Plug,
    admin: true,
    group: 'Employees',
    description:
      'Each employee connects Slack, Telegram, WhatsApp, GitLab, GitHub and Linear as its own account, with a guided setup on its page that checks every step.',
  },
  { key: 'mcp', label: 'MCP servers', icon: Server, admin: true, group: 'Employees' },
  {
    key: 'secrets',
    label: 'Secrets',
    icon: KeyRound,
    admin: true,
    group: 'Employees',
    description: 'Keys and tokens the employees, their environments and apps use by name. The model only ever sees names.',
  },
  { key: 'limits', label: 'Limits', icon: Gauge, admin: true, group: 'Cost and safety' },
  { key: 'pricing', label: 'Pricing', icon: CircleDollarSign, admin: true, group: 'Cost and safety' },
  {
    key: 'control',
    label: 'Kill switch',
    icon: Power,
    admin: true,
    group: 'Cost and safety',
    description: 'Stop every employee at once, and start them again.',
  },
  { key: 'features', label: 'Features', icon: ToggleRight, admin: true, group: 'Cost and safety' },
  {
    key: 'people',
    label: 'People and access',
    icon: UserCog,
    admin: true,
    group: 'Access',
    description: 'Who may sign in and what they may do. AI employees never sign in.',
  },
  { key: 'shares', label: 'Shares', icon: Share2, admin: true, group: 'Access' },
  { key: 'admin-agent', label: 'Admin agent', icon: ShieldCheck, admin: true, group: 'Access' },
  {
    key: 'tokens',
    label: 'API tokens',
    icon: Ticket,
    admin: false,
    group: 'You',
    description: 'Tokens that act as you, for scripts and other agents, and the apps you signed in with.',
  },
  { key: 'agent', label: 'Connect an agent', icon: Bot, admin: false, group: 'You' },
  { key: 'notifications', label: 'Notifications', icon: Bell, admin: false, group: 'You' },
] as const

/** `mcp.tasks.*` style patterns (`**` too) → does the tool match? The deny list wins. */
export function toolAllowed(tool: string, allow: string[], deny: string[]): boolean {
  const match = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(tool)
  return allow.some(match) && !deny.some(match)
}

/** The employee's tool lists, from either shape (`toolAllow`/`toolDeny` or `tools`). */
export function toolLists(d: EmployeeData): { allow: string[]; deny: string[]; flat: boolean } {
  const flat = Array.isArray(d.toolAllow) || Array.isArray(d.toolDeny) || !d.tools
  return flat
    ? { allow: d.toolAllow ?? [], deny: d.toolDeny ?? [], flat }
    : { allow: d.tools.allow ?? [], deny: d.tools.deny ?? [], flat }
}

/** Secret names typed in a box, separated by commas or spaces. */
export const secretNames = (s: string) => [...new Set(s.split(/[\s,]+/).filter((x) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)))]

/** A form's Save, stuck to the bottom of the scrolling column so it's in reach on a long form. */
function SaveBar({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="sticky bottom-0 z-10 -mx-4 flex items-center justify-end gap-2 border-t bg-background/90 px-4 py-3 backdrop-blur md:-mx-10 md:px-10">
      {note && <span className="mr-auto text-micro text-fg-quaternary">{note}</span>}
      {children}
    </div>
  )
}

function EmployeeEditor({ employee, onSaved }: { employee: ApiRecord<EmployeeData>; onSaved(): void }) {
  const api = useApi()
  const d = employee.data
  const lists = toolLists(d)
  const contact = useLoad(
    (a) => (d.contactId ? a.getRecord<ContactData>('contact', d.contactId) : Promise.resolve(null)),
    [d.contactId],
  )
  const [name, setName] = useState(d.name)
  const [title, setTitle] = useState('')
  const [personality, setPersonality] = useState(d.personality ?? '')
  const [instructions, setInstructions] = useState(d.instructions ?? '')
  const [watch, setWatch] = useState(d.watch ?? [])
  const [ack, setAck] = useState(d.ackReaction !== false)
  const [outsiders, setOutsiders] = useState(d.outsiderDms === true)
  const [welcome, setWelcome] = useState(d.slackWelcome !== false)
  const [welcomeText, setWelcomeText] = useState(d.slackWelcomeText ?? '')
  const [examples, setExamples] = useState((d.askExamples ?? []).join('\n'))
  const [envSecrets, setEnvSecrets] = useState((d.envSecrets ?? []).join(', '))
  const [model, setModel] = useState(d.model ?? '')
  const [allow, setAllow] = useState(lists.allow.join('\n'))
  const [deny, setDeny] = useState(lists.deny.join('\n'))
  const [probe, setProbe] = useState('')
  useEffect(() => {
    setName(d.name)
    setPersonality(d.personality ?? '')
    setInstructions(d.instructions ?? '')
    setWatch(d.watch ?? [])
    setAck(d.ackReaction !== false)
    setOutsiders(d.outsiderDms === true)
    setWelcome(d.slackWelcome !== false)
    setWelcomeText(d.slackWelcomeText ?? '')
    setExamples((d.askExamples ?? []).join('\n'))
    setEnvSecrets((d.envSecrets ?? []).join(', '))
    setModel(d.model ?? '')
    const l = toolLists(d)
    setAllow(l.allow.join('\n'))
    setDeny(l.deny.join('\n'))
  }, [d])
  useEffect(() => setTitle(contact.data?.data.role ?? ''), [contact.data])
  const lines = (s: string) =>
    s
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
  const save = async () => {
    try {
      await api.updateRecord<EmployeeData>(
        'employee',
        employee.id,
        {
          ...(name.trim() && name.trim() !== d.name ? { name: name.trim() } : {}),
          personality,
          instructions,
          watch: cleanWatch(watch),
          ackReaction: ack,
          outsiderDms: outsiders,
          slackWelcome: welcome,
          slackWelcomeText: welcomeText.trim(),
          askExamples: lines(examples),
          envSecrets: secretNames(envSecrets),
          model,
          ...(lists.flat
            ? { toolAllow: lines(allow), toolDeny: lines(deny) }
            : { tools: { allow: lines(allow), deny: lines(deny) } }),
        },
        employee.version,
      )
      // The title lives on its contact, where people's titles are.
      if (contact.data && title.trim() !== (contact.data.data.role ?? ''))
        await api.updatePerson(contact.data.id, { role: title.trim() || null })
    } catch (err) {
      // e.g. a rename to a name another employee has.
      toast.error(err instanceof Error ? err.message : String(err))
      return
    }
    toast(`${name.trim() || d.name} saved`, { description: 'Tool and prompt changes reach running sessions at their next run.' })
    onSaved()
    contact.reload()
  }
  const allowed = probe.trim() ? toolAllowed(probe.trim(), lines(allow), lines(deny)) : null
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-8" data-testid="employee-editor">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <EmployeeAvatar name={d.name} id={employee.id} className="size-9" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-title1 font-semibold">{d.name}</div>
          <div className="truncate text-micro text-fg-tertiary" title={employee.id}>
            @{employee.key ?? d.name.toLowerCase()}
            {title ? ` · ${title}` : ''}
          </div>
        </div>
        <Button asChild size="sm" variant="outline">
          <NavLink to={`/employees/${employee.id}`}>
            Its page <ExternalLink />
          </NavLink>
        </Button>
      </div>
      <SettingsSection title="Identity">
        <SettingsCard>
          <SettingsRow
            label="Name"
            hint="Renaming changes its @handle too; its Slack app's name is set in Slack"
            htmlFor="emp-name"
          >
            <Input id="emp-name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
          </SettingsRow>
          <SettingsRow label="Title" hint="Shown under its name in chat and People" htmlFor="emp-title">
            <Input
              id="emp-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Code reviewer"
              className="w-56"
              disabled={!contact.data}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="How it works" description="Neither ever overrides its rules.">
        <SettingsCard>
          <SettingsRow label="Personality" hint="Tone only" htmlFor="emp-personality" stacked>
            <Textarea id="emp-personality" value={personality} onChange={(e) => setPersonality(e.target.value)} rows={3} />
          </SettingsRow>
          <SettingsRow label="Instructions" hint="Standing instructions for every session" htmlFor="emp-instructions" stacked>
            <Textarea
              id="emp-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              rows={5}
              placeholder="When a bug report points at an obvious bug in a repository you can reach, fix it and open a merge request."
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Slack">
        <SettingsCard>
          <SettingsRow
            label="Watched channels"
            hint="It reads what nobody picked up there, and joins in only when it's worth it"
            htmlFor="emp-watch"
            stacked
          >
            <WatchedChannels value={watch} onChange={setWatch} />
          </SettingsRow>
          <SettingsRow label="👀 on pickup" hint="Reacts as soon as a message sets it to work" htmlFor="emp-ack">
            <Switch id="emp-ack" checked={ack} onCheckedChange={setAck} />
          </SettingsRow>
          <SettingsRow
            label="DMs from outsiders"
            hint="Slack guests and people from other organisations may message it directly"
            htmlFor="emp-outsiders"
          >
            <Switch id="emp-outsiders" checked={outsiders} onCheckedChange={setOutsiders} />
          </SettingsRow>
          <SettingsRow
            label="Welcome"
            hint="The first time someone writes to it, it DMs them a short how-to: what it does, how to ask, that it's an AI"
            htmlFor="emp-welcome"
          >
            <Switch id="emp-welcome" checked={welcome} onCheckedChange={setWelcome} />
          </SettingsRow>
          {welcome && (
            <SettingsRow
              label="Welcome text"
              hint="Its own opening line; the how-to follows. Empty: from its name and title"
              htmlFor="emp-welcome-text"
              stacked
            >
              <Textarea
                id="emp-welcome-text"
                value={welcomeText}
                onChange={(e) => setWelcomeText(e.target.value)}
                rows={2}
                placeholder="Hi! I'm Foxy, I look after our releases."
              />
            </SettingsRow>
          )}
          <SettingsRow
            label="Things to ask"
            hint="One per line: on its Home tab, in its welcome and in its slash command's help"
            htmlFor="emp-examples"
            stacked
          >
            <Textarea
              id="emp-examples"
              value={examples}
              onChange={(e) => setExamples(e.target.value)}
              rows={3}
              placeholder="draft the release notes for 2.4"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Model and environments">
        <SettingsCard>
          <SettingsRow label="Model" htmlFor="emp-model">
            <ModelPicker id="emp-model" value={model} onChange={setModel} defaultLabel="Deployment default" className="w-64" />
          </SettingsRow>
          <SettingsRow label="Network" hint="What its sandbox and environments can reach" stacked>
            <NetworkSetting employee={employee} admin onSaved={onSaved} />
          </SettingsRow>
          <SettingsRow
            label="Secrets in environments"
            hint="Names it may set in its environments and apps, e.g. NPM_TOKEN; it never sees the values"
            htmlFor="emp-env-secrets"
            stacked
          >
            <Input
              id="emp-env-secrets"
              value={envSecrets}
              onChange={(e) => setEnvSecrets(e.target.value)}
              placeholder="None"
              className="font-mono text-micro"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Tools" description="Names or patterns such as mcp.linear.*, one per line. The deny list wins.">
        <SettingsCard>
          <div className="grid min-w-0 gap-px bg-border sm:grid-cols-2">
            <div className="bg-card">
              <SettingsRow label="Allowed" htmlFor="emp-allow" stacked>
                <Textarea
                  id="emp-allow"
                  aria-label="Allow list"
                  value={allow}
                  onChange={(e) => setAllow(e.target.value)}
                  rows={6}
                  className="font-mono text-micro"
                />
              </SettingsRow>
            </div>
            <div className="bg-card">
              <SettingsRow label="Denied" htmlFor="emp-deny" stacked>
                <Textarea
                  id="emp-deny"
                  aria-label="Deny list"
                  value={deny}
                  onChange={(e) => setDeny(e.target.value)}
                  rows={6}
                  className="font-mono text-micro"
                />
              </SettingsRow>
            </div>
          </div>
          <SettingsRow label="Check a tool" hint="Whether these lists let it use a tool" htmlFor="emp-probe">
            <span className="flex items-center gap-2">
              {allowed !== null && (
                <span className={cn('shrink-0 text-micro', allowed ? 'text-[var(--green)]' : 'text-[var(--red)]')}>
                  {allowed ? 'allowed' : 'not allowed'}
                </span>
              )}
              <Input
                id="emp-probe"
                value={probe}
                onChange={(e) => setProbe(e.target.value)}
                className="w-56 font-mono text-micro"
                aria-label="Tool name"
                placeholder="e.g. fs.read"
              />
            </span>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SaveBar note="Running sessions pick changes up at their next run.">
        <Button size="sm" onClick={save}>
          Save
        </Button>
      </SaveBar>
    </div>
  )
}

function Employees() {
  const { employees, reload } = useEmployees()
  const [params] = useSearchParams()
  const [sel, setSel] = useState<string | null>(() => params.get('employee'))
  const mobile = useIsMobile()
  const current = employees.find((e) => e.id === sel) ?? employees[0]
  if (!current) return <LoadingRows />
  return (
    <div className="flex min-w-0 flex-col gap-6 lg:flex-row lg:gap-8">
      <div className="flex shrink-0 flex-col gap-2 lg:w-48">
        {mobile ? (
          <FormSelect
            label="Employee"
            value={current.id}
            onChange={setSel}
            options={employees.map((e) => ({
              value: e.id,
              label: (
                <span className="flex items-center gap-2">
                  <EmployeeAvatar name={e.data.name} id={e.id} className="size-4" />
                  {e.data.name}
                </span>
              ),
            }))}
          />
        ) : (
          <nav className="flex flex-col gap-0.5" aria-label="Employees">
            {employees.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setSel(e.id)}
                aria-current={e.id === current.id ? 'true' : undefined}
                className={cn(
                  'flex h-8 items-center gap-2 rounded-md px-2 text-left text-fg-secondary hover:bg-secondary',
                  e.id === current.id && 'bg-secondary text-foreground',
                )}
              >
                <EmployeeAvatar name={e.data.name} id={e.id} className="size-4" />
                <span className="truncate">{e.data.name}</span>
              </button>
            ))}
          </nav>
        )}
        <div className="flex flex-col gap-1 lg:border-t lg:pt-2">
          <NewEmployeeButton />
          <ProposalsLink />
        </div>
      </div>
      <EmployeeEditor employee={current} onSaved={reload} />
    </div>
  )
}

/** The first-party integrations, in the order the employee page shows them (docs/spec.md#integrations). */
const INTEGRATIONS = [
  { name: 'slack', label: 'Slack' },
  { name: 'telegram', label: 'Telegram' },
  { name: 'whatsapp', label: 'WhatsApp' },
  { name: 'gitlab', label: 'GitLab' },
  { name: 'github', label: 'GitHub' },
  { name: 'linear', label: 'Linear' },
] as const

/**
 * An overview: per employee, which integrations have a token and a webhook secret, and whether
 * the GitLab webhooks the harness registered work. Setting them up happens on the employee page.
 */
function Integrations() {
  const mobile = useIsMobile()
  const status = useLoad((a) => a.integrationsStatus(), [])
  useLiveReload(['records:gitlab_hook', 'records:github_hook', 'records:secret'], status.reload)
  const d = status.data
  if (status.error && !d) return <EmptyState text={`Couldn't load the status: ${status.error.message}`} />
  if (!d) return <LoadingRows />
  const word = (enabled: boolean, on?: { token: boolean; webhookSecret: boolean }) =>
    !enabled ? 'off' : !on?.token ? 'not set up' : on.webhookSecret ? 'connected' : 'no webhook'
  const icon = (enabled: boolean, on?: { token: boolean; webhookSecret: boolean }) =>
    !enabled || !on?.token ? 'queued' : on.webhookSecret ? 'completed' : 'paused'
  const hooks = (host: string, h?: { enabled: boolean; provisioningToken?: boolean; reason?: string }) =>
    h &&
    (h.enabled
      ? `${host} webhooks register themselves with ${h.provisioningToken ? 'the provisioning token' : 'each employee’s own token'}.`
      : `${host} webhooks register themselves once ${h.reason ?? 'provisioning is on'}.`)
  return (
    <div className="flex flex-col gap-4" data-testid="integrations-overview">
      {mobile ? (
        <div className="flex flex-col gap-2">
          {d.employees.map((e) => (
            <CardRow
              key={e.id}
              testId="integrations-row"
              icon={<EmployeeAvatar name={e.name} id={e.id} className="size-4" />}
              title={
                <NavLink to={`/employees/${e.id}`} className="hover:text-foreground">
                  {e.name}
                </NavLink>
              }
              trailing={
                <NavLink to={`/employees/${e.id}`} className="text-micro text-[#828fff] hover:underline">
                  Set up
                </NavLink>
              }
              meta={[
                <span key="i" className="flex flex-wrap gap-x-3 gap-y-1">
                  {INTEGRATIONS.map((i) => {
                    const on = e.integrations[i.name]
                    const enabled = d.enabled.includes(i.name)
                    return (
                      <NavLink key={i.name} to={`/employees/${e.id}?setup=${i.name}`} className="flex items-center gap-1">
                        <StatusIcon status={icon(enabled, on)} tooltip={false} className="size-3" />
                        {i.label}: {word(enabled, on)}
                      </NavLink>
                    )
                  })}
                </span>,
              ]}
            />
          ))}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <div className="min-w-[46rem]">
            <div className="grid h-9 grid-cols-[1fr_repeat(5,6rem)_4rem] items-center gap-2 border-b bg-level-1 px-4 text-micro text-fg-tertiary">
              <span>Employee</span>
              {INTEGRATIONS.map((i) => (
                <span key={i.name}>{i.label}</span>
              ))}
              <span />
            </div>
            {d.employees.map((e) => {
              const failed = [
                ...e.gitlabHooks
                  .filter((h) => h.status === 'error')
                  .map((h) => ({ host: 'GitLab', where: h.gitlabProject, error: h.error })),
                ...(e.githubHooks ?? [])
                  .filter((h) => h.status === 'error')
                  .map((h) => ({ host: 'GitHub', where: h.githubRepo, error: h.error })),
              ]
              return (
                <div key={e.id} className="border-b last:border-0" data-testid="integrations-row">
                  <div className="grid h-11 grid-cols-[1fr_repeat(5,6rem)_4rem] items-center gap-2 px-4">
                    <NavLink
                      to={`/employees/${e.id}`}
                      className="flex min-w-0 items-center gap-2 text-fg-secondary hover:text-foreground"
                    >
                      <EmployeeAvatar name={e.name} id={e.id} className="size-5" />
                      <span className="truncate">{e.name}</span>
                    </NavLink>
                    {INTEGRATIONS.map((i) => {
                      const on = e.integrations[i.name]
                      const enabled = d.enabled.includes(i.name)
                      return (
                        <NavLink
                          key={i.name}
                          to={`/employees/${e.id}?setup=${i.name}`}
                          className={cn(
                            'flex items-center gap-1.5 text-micro hover:text-foreground',
                            on?.token && enabled ? 'text-fg-secondary' : 'text-fg-quaternary',
                          )}
                          title={
                            on
                              ? `token ${on.token ? 'set' : 'missing'} · webhook secret ${on.webhookSecret ? 'set' : 'missing'}`
                              : 'turned off on this server'
                          }
                        >
                          <StatusIcon status={icon(enabled, on)} tooltip={false} className="size-3.5" />
                          {word(enabled, on)}
                        </NavLink>
                      )
                    })}
                    <NavLink to={`/employees/${e.id}`} className="justify-self-end text-micro text-[#828fff] hover:underline">
                      Set up
                    </NavLink>
                  </div>
                  {failed.length > 0 && (
                    <p className="px-4 pb-2 pl-11 text-micro text-[var(--status-failed)]">
                      {failed.length} webhook{failed.length === 1 ? '' : 's'} failed: {failed[0]!.host} {failed[0]!.where}:{' '}
                      {failed[0]!.error}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
      <p className="text-micro text-fg-tertiary">
        {hooks('GitLab', d.gitlabHooks)}
        {d.githubHooks && d.enabled.includes('github') && <> {hooks('GitHub', d.githubHooks)}</>}
        {d.gitlabHooks.enabled && !d.gitlabHooks.provisioningToken && (
          <>
            {' '}
            A provisioning token (<code className="font-mono">GITLAB_HOOKS_TOKEN</code>) keeps service accounts at Developer.
          </>
        )}
        {d.githubHooks?.enabled && d.enabled.includes('github') && !d.githubHooks.provisioningToken && (
          <>
            {' '}
            One for GitHub (<code className="font-mono">GITHUB_HOOKS_TOKEN</code>) keeps machine users at Write.
          </>
        )}
      </p>
    </div>
  )
}

function Control() {
  const api = useApi()
  const state = useLoad((a) => a.control(), [])
  const paused = state.data?.paused ?? false
  const pauseAll = usePauseAll(() => state.reload())
  return (
    <div className="flex flex-col gap-4" data-testid="kill-switch">
      <SettingsCard className={cn(paused && 'border-[#fc7840]/40')}>
        <SettingsRow
          label={
            <span className="flex items-center gap-2">
              <StatusIcon status={paused ? 'paused' : 'running'} tooltip={false} className="size-3.5" />
              {paused ? 'Every employee is paused' : 'Every employee is running'}
            </span>
          }
          hint={
            paused
              ? `Paused ${state.data?.pausedAt ? agoPhrase(state.data.pausedAt) : ''}. Resuming queues their runs again.`
              : 'Pausing stops each run after the step it’s on; model calls and container jobs in progress are aborted.'
          }
        >
          <Button
            size="sm"
            variant={paused ? 'default' : 'destructive'}
            onClick={async () => {
              if (!paused) return pauseAll.ask()
              await api.resumeAll()
              state.reload()
              toast('All employees resumed')
            }}
          >
            {paused ? <CirclePlay /> : <CirclePause />}
            {paused ? 'Resume all employees' : 'Pause all employees'}
          </Button>
        </SettingsRow>
      </SettingsCard>
      <p className="text-micro text-fg-tertiary">
        Nothing is lost while paused: messages and events still arrive and wait. Also in the command menu (⌘K).
      </p>
      {pauseAll.dialog}
    </div>
  )
}

const copy = async (text: string, what: string) => {
  try {
    await navigator.clipboard.writeText(text)
    toast(`${what} copied`)
  } catch {
    toast(`Couldn't copy the ${what.toLowerCase()}`, { description: 'Select it and copy it by hand.' })
  }
}

/** A value to copy once (a new token, a sign-in link): highlighted, with Copy. */
function OneTimeValue({
  title,
  value,
  testId,
  onDone,
}: {
  title: ReactNode
  value: string
  testId?: string
  onDone?: () => void
}) {
  return (
    <div className="rounded-xl border border-brand/50 bg-brand/10 p-3" role="status">
      <div className="mb-2 text-mini text-foreground">{title}</div>
      <div className="flex min-w-0 items-center gap-2">
        <code
          className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1 font-mono text-micro"
          data-testid={testId}
        >
          {value}
        </code>
        <Button size="sm" variant="secondary" onClick={() => copy(value, 'Value')}>
          <Copy /> Copy
        </Button>
        {onDone && (
          <Button size="sm" variant="ghost" onClick={onDone}>
            Done
          </Button>
        )}
      </div>
    </div>
  )
}

/** Your API tokens: for scripts and agents, on `/api`, `/ws` and `/mcp`. A new token is shown once. */
function Tokens() {
  const api = useApi()
  const list = useLoad((a) => a.listTokens(), [])
  const [name, setName] = useState('')
  const [created, setCreated] = useState<CreatedApiToken | null>(null)
  const create = async () => {
    const t = await api.createToken(name.trim() ? { name: name.trim() } : {})
    setCreated(t)
    setName('')
    list.reload()
  }
  const tokens = list.data ?? []
  return (
    <div className="flex flex-col gap-8" data-testid="tokens">
      <SettingsSection
        title="Tokens"
        description={
          <>
            Send one as <code className="font-mono text-micro">Authorization: Bearer …</code>: it works for the API, the live
            socket and the MCP server at <code className="font-mono text-micro">/mcp</code>, with your access. To set up Claude
            Code or another agent, see{' '}
            <NavLink to="/settings/agent" className="text-[#828fff] hover:underline">
              Connect an agent
            </NavLink>
            .
          </>
        }
      >
        {created && (
          <OneTimeValue
            title={<>New token{created.name ? ` “${created.name}”` : ''}: copy it now, it won’t be shown again.</>}
            value={created.token}
            testId="new-token"
            onDone={() => setCreated(null)}
          />
        )}
        <SettingsCard>
          {!tokens.length && <div className="px-4 py-3 text-mini text-fg-tertiary">No tokens yet.</div>}
          {tokens.map((t) => (
            <div key={t.id} className="flex min-h-11 min-w-0 items-center gap-3 px-4 py-2">
              <Ticket className={cn('size-3.5 shrink-0', t.revoked ? 'text-fg-quaternary' : 'text-fg-tertiary')} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn('truncate text-mini', t.revoked ? 'text-fg-quaternary line-through' : 'text-foreground')}>
                  {t.name ?? 'Unnamed token'}
                </span>
                <span className="truncate text-micro text-fg-quaternary" title={formatDateTime(t.createdAt)}>
                  {t.revoked ? 'revoked' : `created ${agoPhrase(t.createdAt)}`}
                </span>
              </span>
              {!t.revoked && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-fg-tertiary"
                  aria-label={`Revoke ${t.name ?? t.id}`}
                  onClick={async () => {
                    await api.revokeToken(t.id)
                    toast(`${t.name ?? 'Token'} revoked`, { description: 'It stops working right away.' })
                    list.reload()
                  }}
                >
                  Revoke
                </Button>
              )}
            </div>
          ))}
          <form
            className="flex min-w-0 flex-wrap items-center gap-2 bg-level-1 px-4 py-3"
            onSubmit={(e) => {
              e.preventDefault()
              void create()
            }}
          >
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="What it’s for, e.g. laptop"
              className="min-w-0 flex-1 sm:max-w-72"
              aria-label="Token name"
            />
            <Button size="sm" type="submit">
              Create token
            </Button>
          </form>
        </SettingsCard>
      </SettingsSection>
      <ConnectedApps />
    </div>
  )
}

/** Apps you signed in with OAuth (Claude.ai, ChatGPT, Cursor, Claude Code…): last use and Disconnect. Admins: everyone's. */
function ConnectedApps() {
  const api = useApi()
  const { can } = useAuth()
  const admin = can('admin')
  const [all, setAll] = useState(false)
  const list = useLoad((a) => a.connectedApps(all ? { all: true } : {}), [all])
  const apps = list.data ?? []
  return (
    <SettingsSection
      title="Connected apps"
      description={`Apps that signed in with OAuth to act as ${all ? 'people' : 'you'} on the MCP server. Disconnecting one stops it at once; it can sign in again only if ${all ? 'its person approves' : 'you approve'} it again.`}
      actions={
        admin && (
          <span className="flex items-center gap-2 text-micro text-fg-tertiary">
            <Switch checked={all} onCheckedChange={setAll} aria-label="Everyone's apps" />
            Everyone's
          </span>
        )
      }
      testId="connected-apps"
    >
      <SettingsCard>
        {!list.loading && !apps.length && <div className="px-4 py-3 text-mini text-fg-tertiary">No apps connected.</div>}
        {apps.map((x) => (
          <div key={x.id} className="flex min-h-11 min-w-0 items-center gap-3 px-4 py-2">
            <Bot className="size-3.5 shrink-0 text-fg-tertiary" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-mini text-foreground">{x.clientName}</span>
                {x.resource === 'admin' && (
                  <span className="rounded-full border px-1.5 text-tiny text-fg-tertiary">admin server</span>
                )}
              </span>
              <span className="truncate text-micro text-fg-quaternary">
                {x.redirectHost}
                {all ? ` · ${x.contactName ?? 'someone'}` : ''} ·{' '}
                {x.lastUsedAt ? `used ${agoPhrase(x.lastUsedAt)}` : 'not used yet'}
              </span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="text-fg-tertiary"
              aria-label={`Disconnect ${x.clientName}`}
              onClick={async () => {
                await api.revokeConnectedApp(x.id)
                toast(`${x.clientName} disconnected`, { description: 'Its tokens stop working right away.' })
                list.reload()
              }}
            >
              <Unplug /> Disconnect
            </Button>
          </div>
        ))}
      </SettingsCard>
    </SettingsSection>
  )
}

const ACCESS: { value: Access; label: string; text: string }[] = [
  { value: 'viewer', label: 'Viewer', text: 'Reads sessions, chat and knowledge' },
  { value: 'member', label: 'Member', text: 'Also chats, steers their own work and edits knowledge' },
  { value: 'admin', label: 'Admin', text: 'Also manages employees, secrets, limits and everything in Settings' },
]

/** People's access, and one-time sign-in links to hand out (admins). */
function People() {
  const api = useApi()
  const mobile = useIsMobile()
  const list = useLoad(
    (a) =>
      a.listRecords<ContactData & { access?: Access }>('contact', {
        where: { kind: 'person' },
        orderBy: 'name',
        dir: 'asc',
        limit: 500,
      }),
    [],
  )
  const [link, setLink] = useState<{ name: string; url: string } | null>(null)
  const [q, setQ] = useState('')
  if (!list.data) return <LoadingRows />
  const people = list.data.items
  const needle = q.trim().toLowerCase()
  const shown = people.filter((c) => !needle || `${c.data.name} ${c.data.email ?? ''}`.toLowerCase().includes(needle))
  const count = (a: Access) => people.filter((c) => (c.data.access ?? 'viewer') === a).length
  const setAccess = async (c: (typeof people)[number], access: Access) => {
    try {
      await api.updateRecord('contact', c.id, { access }, c.version)
      toast(`${c.data.name} is now ${access === 'admin' ? 'an' : 'a'} ${access}`)
      list.reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  const signIn = async (c: (typeof people)[number]) => {
    const l = await api.createLoginLink({ contactId: c.id })
    setLink({ name: c.data.name, url: l.url })
  }
  return (
    <div className="flex flex-col gap-6" data-testid="people">
      <div className="grid gap-2 sm:grid-cols-3">
        {ACCESS.map((a) => (
          <div key={a.value} className="rounded-xl border bg-card px-4 py-3">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-mini font-medium text-foreground">{a.label}s</span>
              <span className="text-micro text-fg-tertiary tabular-nums">{count(a.value)}</span>
            </div>
            <p className="mt-0.5 text-micro text-fg-tertiary">{a.text}</p>
          </div>
        ))}
      </div>
      {link && (
        <OneTimeValue
          title={<>Sign-in link for {link.name}: send it to them privately. It works once, for 15 minutes.</>}
          value={link.url}
          onDone={() => setLink(null)}
        />
      )}
      <SettingsSection
        title={pluralize(people.length, 'person', 'people')}
        actions={
          <div className="relative w-56 max-w-full">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search people"
              aria-label="Search people"
              className="h-7 pl-7 text-mini"
            />
          </div>
        }
      >
        <SettingsCard>
          {!shown.length && <div className="px-4 py-3 text-mini text-fg-tertiary">Nobody matches.</div>}
          {shown.map((c) => (
            <div key={c.id} className="flex min-h-12 min-w-0 items-center gap-3 px-4 py-2" data-testid="person-access">
              <PersonAvatar name={c.data.name} contactId={c.id} className="size-6" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-mini text-foreground">{c.data.name}</span>
                {c.data.email && <span className="truncate text-micro text-fg-tertiary">{c.data.email}</span>}
              </span>
              <FormSelect
                label={`Access of ${c.data.name}`}
                size="sm"
                className="w-28"
                value={c.data.access ?? 'viewer'}
                onChange={(v) => setAccess(c, v)}
                options={ACCESS.map((a) => ({ value: a.value, label: a.label }))}
              />
              {mobile ? (
                <RowActions
                  label={`Actions for ${c.data.name}`}
                  actions={[{ label: 'Sign-in link', icon: <Link2 />, onSelect: () => signIn(c) }]}
                />
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-fg-tertiary"
                  aria-label={`Sign-in link for ${c.data.name}`}
                  onClick={() => signIn(c)}
                >
                  <Link2 /> Sign-in link
                </Button>
              )}
            </div>
          ))}
        </SettingsCard>
      </SettingsSection>
      <SettingsNote>
        People sign in with the company’s account (Slack or Google, as this server is set up). A sign-in link is for someone who
        can’t: it works once, for 15 minutes.
      </SettingsNote>
    </div>
  )
}

export function SettingsPage() {
  const { can } = useAuth()
  const admin = can('admin')
  const sections = SECTIONS.filter((s) => admin || !s.admin)
  const { section = sections[0]!.key } = useParams()
  const current = SECTIONS.find((s) => s.key === section)
  const allowed = !!current && (admin || !current.admin)
  const nav = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  // On a phone the section row scrolls sideways: keep the open section in view. A new section starts at the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again when the open section changes
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    body.current?.scrollTo?.({ top: 0 })
  }, [section])
  // Triggers used to have a section here too: there is one place for them now.
  if (section === 'triggers') return <Navigate to="/triggers" replace />
  const description = current && 'description' in current ? current.description : undefined
  return (
    <Page title="Settings" icon={<Settings />} className="flex flex-col md:flex-row">
      {/* Grouped on wide screens; one row that scrolls sideways on a phone, so the section itself stays in view. */}
      <nav
        className="flex shrink-0 gap-0.5 overflow-x-auto border-b p-2 [scrollbar-width:none] md:block md:w-56 md:overflow-y-auto md:border-r md:border-b-0 md:px-3 md:py-4"
        aria-label="Settings"
        ref={nav}
      >
        {sections.map((s, i) => (
          <Fragment key={s.key}>
            {(i === 0 || sections[i - 1]!.group !== s.group) && sections.length > 3 && (
              <div className={cn('hidden px-2 pb-1 text-micro font-medium text-fg-quaternary md:block', i > 0 && 'pt-4')}>
                {s.group}
              </div>
            )}
            <NavLink
              to={`/settings/${s.key}`}
              className={cn(
                'flex h-7 shrink-0 items-center gap-2 rounded-md px-2 whitespace-nowrap text-fg-secondary hover:bg-secondary',
                section === s.key && 'bg-secondary text-foreground',
              )}
            >
              <s.icon className="size-4 text-fg-tertiary" />
              {s.label}
            </NavLink>
          </Fragment>
        ))}
      </nav>
      <div ref={body} className="min-w-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-[880px] px-4 pt-6 pb-12 md:px-10 md:pt-8">
          <header className={description && allowed ? 'mb-6' : 'mb-1.5'}>
            <h2 className="text-title2 font-semibold text-foreground" data-assistant-target={`settings-${section}`}>
              {current?.label}
            </h2>
            {description && allowed && <p className="mt-1 max-w-[640px] text-mini text-fg-tertiary">{description}</p>}
          </header>
          {!allowed && <EmptyState text="Only admins can see this." />}
          {allowed && section === 'employees' && <Employees />}
          {allowed && section === 'secrets' && <SecretsSettings />}
          {allowed && section === 'integrations' && <Integrations />}
          {allowed && section === 'mcp' && <McpServers heading={false} />}
          {allowed && section === 'limits' && <LimitsSettings />}
          {allowed && section === 'pricing' && <PricingSettings />}
          {allowed && section === 'features' && <FeatureSettings />}
          {allowed && section === 'control' && <Control />}
          {allowed && section === 'people' && <People />}
          {allowed && section === 'shares' && <SharesSettings />}
          {allowed && section === 'agent' && <ConnectAgent />}
          {allowed && section === 'admin-agent' && <AdminAgent />}
          {allowed && section === 'tokens' && <Tokens />}
          {allowed && section === 'notifications' && <NotificationSettings />}
        </div>
      </div>
    </Page>
  )
}
