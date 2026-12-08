import type { Access, ApiRecord, CapturedSecretInfo, ContactData, CreatedApiToken, EmployeeData, SecretScope } from '@mp/api'
import {
  Bell,
  Bot,
  Check,
  ShieldCheck,
  CircleDollarSign,
  CirclePause,
  CirclePlay,
  Copy,
  Gauge,
  KeyRound,
  Link2,
  Plug,
  Power,
  Server,
  Settings,
  Share2,
  Ticket,
  ToggleRight,
  Trash2,
  UserCog,
  Users,
} from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { Navigate, NavLink, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { CardRow } from '@/components/card-row.tsx'
import { EmptyState, LoadingRows } from '@/components/empty.tsx'
import { FormSelect } from '@/components/form-select.tsx'
import { ConfirmDialog } from '@/components/knowledge-ui.tsx'
import { RowActions } from '@/components/row-actions.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { Page, SectionTitle } from '@/components/page.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { NetworkSetting } from '@/components/network-setting.tsx'
import { WatchedChannels, cleanWatch } from '@/components/watched-channels.tsx'
import { NewEmployeeButton } from '@/components/new-employee-dialog.tsx'
import { usePauseAll } from '@/components/kill-switch.tsx'
import { ProposalsLink } from '@/pages/proposals.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { ModelPicker } from '@/components/model-picker.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLiveReload, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { agoPhrase, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'
import { McpServers } from '@/components/mcp-servers.tsx'
import { AdminAgent } from '@/components/admin-agent.tsx'
import { ConnectAgent } from '@/components/connect-agent.tsx'
import { NotificationSettings } from '@/components/notification-settings.tsx'
import { LimitsSettings } from '@/components/limits-settings.tsx'
import { PricingSettings } from '@/components/pricing-settings.tsx'
import { FeatureSettings } from '@/components/feature-settings.tsx'
import { SharesSettings } from '@/components/preview-shares.tsx'

/** Settings sections; `admin` ones are hidden from everyone else (the server refuses them anyway). */
const SECTIONS = [
  { key: 'employees', label: 'Employees', icon: Users, admin: true, group: 'Employees' },
  { key: 'integrations', label: 'Integrations', icon: Plug, admin: true, group: 'Employees' },
  { key: 'mcp', label: 'MCP servers', icon: Server, admin: true, group: 'Employees' },
  { key: 'secrets', label: 'Secrets', icon: KeyRound, admin: true, group: 'Employees' },
  { key: 'limits', label: 'Limits', icon: Gauge, admin: true, group: 'Cost and safety' },
  { key: 'pricing', label: 'Pricing', icon: CircleDollarSign, admin: true, group: 'Cost and safety' },
  { key: 'control', label: 'Kill switch', icon: Power, admin: true, group: 'Cost and safety' },
  { key: 'features', label: 'Features', icon: ToggleRight, admin: true, group: 'Cost and safety' },
  { key: 'people', label: 'People and access', icon: UserCog, admin: true, group: 'Access' },
  { key: 'shares', label: 'Shares', icon: Share2, admin: true, group: 'Access' },
  { key: 'admin-agent', label: 'Admin agent', icon: ShieldCheck, admin: true, group: 'Access' },
  { key: 'tokens', label: 'API tokens', icon: Ticket, admin: false, group: 'You' },
  { key: 'agent', label: 'Connect an agent', icon: Bot, admin: false, group: 'You' },
  { key: 'notifications', label: 'Notifications', icon: Bell, admin: false, group: 'You' },
] as const

/** `mcp.tasks.*` style patterns (`**` too) → does the tool match? The deny list wins. */
export function toolAllowed(tool: string, allow: string[], deny: string[]): boolean {
  const match = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(tool)
  return allow.some(match) && !deny.some(match)
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid items-start gap-1 py-2 sm:grid-cols-[160px_1fr] sm:gap-4">
      <label htmlFor={id} className="pt-1.5">
        <span className="block text-fg-secondary">{label}</span>
        {hint && <span className="block text-micro text-fg-quaternary">{hint}</span>}
      </label>
      <div className="min-w-0">{children}</div>
    </div>
  )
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
    <div className="min-w-0 max-w-[720px] flex-1" data-testid="employee-editor">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <EmployeeAvatar name={d.name} className="size-8" />
        <div className="min-w-0">
          <div className="truncate text-title1 font-semibold">{d.name}</div>
          <div className="truncate text-micro text-fg-quaternary" title={employee.id}>
            @{employee.key ?? d.name.toLowerCase()}
            {title ? ` · ${title}` : ''}
          </div>
        </div>
        <Button asChild size="sm" variant="outline" className="ml-auto">
          <NavLink to={`/employees/${employee.id}`}>Integrations, SSH key and activity</NavLink>
        </Button>
      </div>
      <Field id="emp-name" label="Name" hint="Renaming changes its @handle too; its Slack app's name is set in Slack">
        <Input id="emp-name" value={name} onChange={(e) => setName(e.target.value)} className="max-w-72" />
      </Field>
      <Field id="emp-title" label="Title" hint="Shown under its name in chat and People, e.g. Code reviewer">
        <Input
          id="emp-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="AI employee"
          className="max-w-72"
          disabled={!contact.data}
        />
      </Field>
      <Field id="emp-personality" label="Personality" hint="Tone only; never overrides the rules">
        <Textarea id="emp-personality" value={personality} onChange={(e) => setPersonality(e.target.value)} rows={3} />
      </Field>
      <Field id="emp-instructions" label="Instructions" hint="Standing instructions for every session; never override the rules">
        <Textarea
          id="emp-instructions"
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          rows={5}
          placeholder="When a bug report points at an obvious bug in a repository you can reach, fix it and open a merge request."
        />
      </Field>
      <Field
        id="emp-watch"
        label="Watched channels"
        hint="It reads what nobody picked up there, and joins in only when it's worth it"
      >
        <WatchedChannels value={watch} onChange={setWatch} />
      </Field>
      <Field id="emp-ack" label="👀 on pickup" hint="Reacts in Slack as soon as a message sets it to work">
        <Switch id="emp-ack" checked={ack} onCheckedChange={setAck} />
      </Field>
      <Field
        id="emp-outsiders"
        label="DMs from outsiders"
        hint="Slack guests and people from other organisations may message it directly"
      >
        <Switch id="emp-outsiders" checked={outsiders} onCheckedChange={setOutsiders} />
      </Field>
      <Field
        id="emp-welcome"
        label="Welcome in Slack"
        hint="The first time someone writes to it, it DMs them a short how-to: what it does, how to ask, that it's an AI"
      >
        <Switch id="emp-welcome" checked={welcome} onCheckedChange={setWelcome} />
      </Field>
      <Field
        id="emp-welcome-text"
        label="Welcome text"
        hint="Its own opening line; the how-to follows. Empty: from its name and title"
      >
        <Textarea
          id="emp-welcome-text"
          value={welcomeText}
          onChange={(e) => setWelcomeText(e.target.value)}
          rows={2}
          placeholder="Hi! I'm Foxy, I look after our releases."
        />
      </Field>
      <Field
        id="emp-examples"
        label="Things to ask"
        hint="One per line: shown on its Slack Home tab, in its welcome and in its slash command's help"
      >
        <Textarea
          id="emp-examples"
          value={examples}
          onChange={(e) => setExamples(e.target.value)}
          rows={3}
          placeholder="draft the release notes for 2.4"
        />
      </Field>
      <Field id="emp-model" label="Model">
        <ModelPicker id="emp-model" value={model} onChange={setModel} defaultLabel="Deployment default" className="max-w-96" />
      </Field>
      <Field id="emp-network" label="Network" hint="What its sandbox and environments can reach">
        <NetworkSetting employee={employee} admin onSaved={onSaved} />
      </Field>
      <Field
        id="emp-env-secrets"
        label="Secrets in environments"
        hint="Secret names it may set in its environments with env.up, e.g. NPM_TOKEN; it never sees the values"
      >
        <Input
          id="emp-env-secrets"
          value={envSecrets}
          onChange={(e) => setEnvSecrets(e.target.value)}
          placeholder="None"
          className="font-mono text-micro"
        />
      </Field>
      <Field id="emp-allow" label="Allow list" hint="Names or patterns, one per line">
        <Textarea
          id="emp-allow"
          value={allow}
          onChange={(e) => setAllow(e.target.value)}
          rows={5}
          className="font-mono text-micro"
        />
      </Field>
      <Field id="emp-deny" label="Deny list" hint="Wins over the allow list">
        <Textarea
          id="emp-deny"
          value={deny}
          onChange={(e) => setDeny(e.target.value)}
          rows={3}
          className="font-mono text-micro"
        />
      </Field>
      <Field id="emp-probe" label="Check a tool">
        <span className="flex items-center gap-2">
          <Input
            value={probe}
            onChange={(e) => setProbe(e.target.value)}
            className="font-mono text-micro"
            aria-label="Tool name"
            placeholder="A tool name, e.g. fs.read"
          />
          {allowed !== null && (
            <span className={cn('shrink-0 text-micro', allowed ? 'text-[var(--green)]' : 'text-[var(--red)]')}>
              {allowed ? 'allowed' : 'not allowed'}
            </span>
          )}
        </span>
      </Field>
      <div className="flex justify-end pt-2">
        <Button size="sm" onClick={save}>
          Save
        </Button>
      </div>
    </div>
  )
}

function Employees() {
  const { employees, reload } = useEmployees()
  const [params] = useSearchParams()
  const [sel, setSel] = useState<string | null>(() => params.get('employee'))
  const current = employees.find((e) => e.id === sel) ?? employees[0]
  if (!current) return <LoadingRows />
  return (
    <div className="flex flex-col gap-6 md:flex-row">
      <div className="flex shrink-0 flex-col md:w-48">
        <div className="mb-2 flex flex-col gap-1">
          <NewEmployeeButton />
          <ProposalsLink />
        </div>
        {employees.map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => setSel(e.id)}
            className={cn(
              'flex h-8 items-center gap-2 rounded-md px-2 text-left hover:bg-secondary',
              e.id === current.id && 'bg-secondary text-foreground',
            )}
          >
            <EmployeeAvatar name={e.data.name} className="size-4" />
            {e.data.name}
          </button>
        ))}
      </div>
      <EmployeeEditor employee={current} onSaved={reload} />
    </div>
  )
}

/**
 * Keys people pasted into messages (docs/spec.md "Keys pasted into messages"): saved as pending secrets, usable only
 * on the sender's behalf until an admin keeps one for the employee (an employee secret, allowed in its environments)
 * or deletes it. Names only, never values.
 */
function PastedKeys({ onKept }: { onKept(): void }) {
  const api = useApi()
  const { employees } = useEmployees()
  const list = useLoad((a) => a.capturedSecrets(), [])
  useLiveReload(['records:captured_secret'], list.reload)
  const [deleting, setDeleting] = useState<CapturedSecretInfo | null>(null)
  const pending = (list.data ?? []).filter((c) => c.status === 'pending')
  const decided = (list.data ?? []).filter((c) => c.status !== 'pending').slice(0, 10)
  if (!pending.length && !decided.length) return null
  const from = (c: CapturedSecretInfo) =>
    `${c.contactName ?? 'someone unknown'} · ${c.source === 'chat' ? 'harness chat' : c.source.replace(/^integration:/, '')}${
      c.employeeName ? ` → ${c.employeeName}` : ''
    } · ${timeAgo(c.createdAt)} ago`
  const keep = async (c: CapturedSecretInfo, employeeId?: string) => {
    try {
      const kept = await api.keepCapturedSecret(c.id, employeeId ? { employeeId } : {})
      toast(`${kept.keptAs} kept`, { description: 'Now a secret of the employee, allowed in its environments.' })
      list.reload()
      onKept()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <div className="mb-6" data-testid="pasted-keys">
      <SectionTitle className="mb-2">Keys pasted into messages</SectionTitle>
      <p className="mb-3 text-mini text-fg-tertiary">
        Taken out of the message and saved. The employee uses one only for the person who sent it until you keep it. Keys posted
        in a channel should be rotated.
      </p>
      <div className="rounded-xl border">
        {pending.map((c) => (
          <div key={c.id} className="flex min-h-10 flex-wrap items-center gap-3 border-b px-3 py-1.5 last:border-0">
            <KeyRound className="size-3.5 shrink-0 text-fg-tertiary" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-micro text-foreground">{c.name}</span>
              <span className="block truncate text-micro text-fg-tertiary">
                {from(c)}
                {c.shared ? ' · posted in a channel: rotate it' : ''}
              </span>
            </span>
            {c.employeeId ? (
              <Button size="sm" variant="outline" onClick={() => keep(c)} aria-label={`Keep ${c.name}`}>
                <Check /> Keep
              </Button>
            ) : (
              <FormSelect
                label={`Keep ${c.name} for`}
                className="w-40"
                value={'' as string}
                placeholder="Keep for…"
                onChange={(v) => keep(c, v)}
                options={employees.map((e) => ({ value: e.id, label: e.data.name }))}
              />
            )}
            <RowActions
              label={`Actions for ${c.name}`}
              actions={[{ label: 'Delete', icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(c) }]}
            />
          </div>
        ))}
        {decided.map((c) => (
          <div key={c.id} className="flex min-h-9 items-center gap-3 border-b px-3 py-1 text-fg-quaternary last:border-0">
            <KeyRound className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-micro">
              <span className="font-mono">{c.keptAs ?? c.name}</span> ·{' '}
              {c.status === 'kept' ? `kept${c.decidedAt ? ` ${timeAgo(c.decidedAt)} ago` : ''}` : 'deleted'} · {from(c)}
            </span>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'the key'}?`}
        description="Its value is deleted. It stays masked if it turns up again. Ask the sender to rotate it."
        confirm="Delete"
        onConfirm={async () => {
          if (!deleting) return
          await api.deleteCapturedSecret(deleting.id)
          setDeleting(null)
          list.reload()
        }}
      />
    </div>
  )
}

function Secrets() {
  const api = useApi()
  const { employees, name } = useEmployees()
  const list = useLoad((a) => a.secrets(), [])
  const [form, setForm] = useState({ name: '', value: '', scope: 'global' as SecretScope['type'], id: '' })
  const [projectName, setProjectName] = useState('')
  const [deleting, setDeleting] = useState<{ name: string; scope: SecretScope } | null>(null)
  const mobile = useIsMobile()
  const projects = useLoad((a) => a.listRecords<{ name: string }>('project', { limit: 500 }), [])
  const projectLabel = (id: string) => projects.data?.items.find((p) => p.id === id)?.data.name ?? 'a project'
  const scopeLabel = (s: SecretScope) =>
    s.type === 'global'
      ? 'Everyone'
      : s.type === 'employee'
        ? `Employee · ${name(s.id ?? '')}`
        : s.type === 'project'
          ? `Project · ${projectLabel(s.id ?? '')}`
          : `Tool · ${s.id}`
  const add = async () => {
    const scope: SecretScope = form.scope === 'global' ? { type: 'global' } : { type: form.scope, id: form.id }
    await api.putSecret(form.name.trim(), form.value, scope)
    toast(`${form.name} saved`, { description: 'The value is write-only and never shown again.' })
    setForm({ ...form, name: '', value: '' })
    list.reload()
  }
  return (
    <div className="max-w-[760px]">
      <p className="mb-4 text-fg-tertiary">
        Secret values are injected into tool calls like environment variables. The model only sees names. Values can be written,
        never read back.
      </p>
      <PastedKeys onKept={list.reload} />
      <div className={cn(!mobile && 'rounded-xl border', mobile && 'flex flex-col gap-2')} data-testid="secrets">
        {(list.data ?? []).map((s) =>
          mobile ? (
            <CardRow
              key={`${s.name}-${s.scope.type}-${s.scope.id}`}
              icon={<KeyRound />}
              title={<span className="font-mono text-micro text-foreground">{s.name}</span>}
              trailing={
                <RowActions
                  label={`Actions for ${s.name}`}
                  actions={[{ label: 'Delete', icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(s) }]}
                />
              }
              meta={[scopeLabel(s.scope), s.lastUsedAt ? `used ${timeAgo(s.lastUsedAt)} ago` : 'never used']}
            />
          ) : (
            <div
              key={`${s.name}-${s.scope.type}-${s.scope.id}`}
              className="flex min-h-10 items-center gap-3 border-b px-3 py-1.5 last:border-0"
            >
              <KeyRound className="size-3.5 shrink-0 text-fg-tertiary" />
              <span className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
                <span className="block truncate font-mono text-micro text-foreground">{s.name}</span>
                <span className="block truncate text-micro text-fg-tertiary">{scopeLabel(s.scope)}</span>
              </span>
              <span className="hidden font-mono text-micro text-fg-quaternary sm:inline">••••••••</span>
              <span className="shrink-0 text-right text-micro whitespace-nowrap text-fg-quaternary sm:w-28">
                {s.lastUsedAt ? `used ${timeAgo(s.lastUsedAt)} ago` : 'never used'}
              </span>
              <RowActions
                label={`Actions for ${s.name}`}
                actions={[{ label: 'Delete', icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(s) }]}
              />
            </div>
          ),
        )}
      </div>
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'the secret'}?`}
        description={`${deleting ? scopeLabel(deleting.scope) : ''}: tools that use it stop working until it’s set again.`}
        confirm="Delete"
        onConfirm={async () => {
          if (!deleting) return
          await api.deleteSecret(deleting.name, deleting.scope)
          setDeleting(null)
          list.reload()
        }}
      />
      <SectionTitle className="mt-6 mb-2">Add or replace a secret</SectionTitle>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value.toUpperCase() })}
          placeholder="NAME"
          className="w-44 font-mono text-micro"
          aria-label="Secret name"
        />
        <FormSelect
          label="Scope"
          className="w-36"
          value={form.scope}
          onChange={(v) => setForm({ ...form, scope: v as SecretScope['type'], id: '' })}
          options={[
            { value: 'global', label: 'Everyone' },
            { value: 'employee', label: 'One employee' },
            { value: 'project', label: 'One project' },
            { value: 'tool', label: 'One tool' },
          ]}
        />
        {form.scope === 'employee' ? (
          <FormSelect
            label="Employee"
            className="w-44"
            value={form.id}
            placeholder="Pick an employee"
            onChange={(v) => setForm({ ...form, id: v })}
            options={employees.map((e) => ({ value: e.id, label: e.data.name }))}
          />
        ) : form.scope === 'project' ? (
          form.id ? (
            <button
              type="button"
              onClick={() => setForm({ ...form, id: '' })}
              className="h-8 max-w-44 truncate rounded-md border px-2 text-mini"
              aria-label="Change project"
              title="Change project"
            >
              {projectName || form.id}
            </button>
          ) : (
            <RecordPicker
              kinds={['project']}
              placeholder="Project…"
              className="w-44"
              onPick={(o) => {
                setProjectName(o.label)
                setForm({ ...form, id: o.id })
              }}
            />
          )
        ) : form.scope !== 'global' ? (
          <Input
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
            placeholder="tool name"
            className="w-44 font-mono text-micro"
            aria-label="Scope id"
          />
        ) : null}
        <Input
          type="password"
          autoComplete="off"
          value={form.value}
          onChange={(e) => setForm({ ...form, value: e.target.value })}
          placeholder="Value"
          className="w-48"
          aria-label="Secret value"
        />
        <Button size="sm" onClick={add} disabled={!form.name.trim() || !form.value || (form.scope !== 'global' && !form.id)}>
          Save secret
        </Button>
      </div>
    </div>
  )
}

/** The first-party integrations, in the order the employee page shows them (docs/spec.md#integrations). */
const INTEGRATIONS = [
  { name: 'slack', label: 'Slack' },
  { name: 'telegram', label: 'Telegram' },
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
  return (
    <div className="max-w-[760px]" data-testid="integrations-overview">
      <p className="mb-4 text-fg-tertiary">
        Each employee connects Slack, Telegram, GitLab, GitHub and Linear as its own account, with a guided setup on its page that
        checks every step. GitLab webhooks register themselves{' '}
        {d.gitlabHooks.enabled ? (
          <>
            with {d.gitlabHooks.provisioningToken ? 'the provisioning token' : 'each employee’s own token'}
            {d.gitlabHooks.provisioningToken ? '' : ' (set GITLAB_HOOKS_TOKEN to keep service accounts at Developer)'}.
          </>
        ) : (
          <>once {d.gitlabHooks.reason ?? 'provisioning is on'}.</>
        )}
        {d.githubHooks && d.enabled.includes('github') && (
          <>
            {' '}
            GitHub webhooks too,{' '}
            {d.githubHooks.enabled ? (
              <>
                with {d.githubHooks.provisioningToken ? 'the provisioning token' : 'each employee’s own token'}
                {d.githubHooks.provisioningToken ? '' : ' (set GITHUB_HOOKS_TOKEN to keep machine users at Write)'}.
              </>
            ) : (
              <>once {d.githubHooks.reason ?? 'provisioning is on'}.</>
            )}
          </>
        )}
      </p>
      {mobile ? (
        <div className="flex flex-col gap-2">
          {d.employees.map((e) => (
            <CardRow
              key={e.id}
              testId="integrations-row"
              icon={<EmployeeAvatar name={e.name} className="size-4" />}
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
                        <StatusIcon
                          status={!enabled || !on?.token ? 'queued' : on.webhookSecret ? 'completed' : 'paused'}
                          tooltip={false}
                          className="size-3"
                        />
                        {i.label}:{' '}
                        {!enabled ? 'disabled' : !on?.token ? 'not set up' : on.webhookSecret ? 'connected' : 'no webhook'}
                      </NavLink>
                    )
                  })}
                </span>,
              ]}
            />
          ))}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border">
          <div className="min-w-[46rem]">
            <div className="grid h-8 grid-cols-[1fr_repeat(5,5.75rem)_5rem] items-center gap-2 border-b bg-level-1 px-3 text-micro text-fg-tertiary">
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
                  <div className="grid h-9 grid-cols-[1fr_repeat(5,5.75rem)_5rem] items-center gap-2 px-3">
                    <NavLink
                      to={`/employees/${e.id}`}
                      className="flex min-w-0 items-center gap-2 text-fg-secondary hover:text-foreground"
                    >
                      <EmployeeAvatar name={e.name} className="size-4" />
                      <span className="truncate">{e.name}</span>
                    </NavLink>
                    {INTEGRATIONS.map((i) => {
                      const on = e.integrations[i.name]
                      const enabled = d.enabled.includes(i.name)
                      return (
                        <NavLink
                          key={i.name}
                          to={`/employees/${e.id}?setup=${i.name}`}
                          className="flex items-center gap-1.5 text-micro text-fg-tertiary hover:text-foreground"
                          title={
                            on
                              ? `token ${on.token ? 'set' : 'missing'} · webhook secret ${on.webhookSecret ? 'set' : 'missing'}`
                              : 'disabled'
                          }
                        >
                          <StatusIcon
                            status={!enabled || !on?.token ? 'queued' : on.webhookSecret ? 'completed' : 'paused'}
                            tooltip={false}
                            className="size-3.5"
                          />
                          {!enabled ? 'disabled' : !on?.token ? 'not set up' : on.webhookSecret ? 'connected' : 'no webhook'}
                        </NavLink>
                      )
                    })}
                    <NavLink to={`/employees/${e.id}`} className="justify-self-end text-micro text-[#828fff] hover:underline">
                      Set up
                    </NavLink>
                  </div>
                  {failed.length > 0 && (
                    <p className="px-3 pb-2 pl-9 text-micro text-[var(--status-failed)]">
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
    </div>
  )
}

function Control() {
  const api = useApi()
  const state = useLoad((a) => a.control(), [])
  const paused = state.data?.paused ?? false
  const pauseAll = usePauseAll(() => state.reload())
  return (
    <div className="max-w-[560px] rounded-xl border bg-card p-5" data-testid="kill-switch">
      <p className="mb-4 text-fg-tertiary">
        Pauses every employee at once. Each run stops after the step it's on; model calls and container jobs in progress are
        aborted. Nothing is lost: resuming queues the runs again.
      </p>
      <div className="flex items-center gap-3">
        <Button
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
        <span className="text-micro text-fg-tertiary">
          {paused ? `Paused ${state.data?.pausedAt ? `${timeAgo(state.data.pausedAt)} ago` : ''}` : 'Everything is running'}
        </span>
      </div>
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
    <div className="max-w-[760px]" data-testid="tokens">
      <p className="mb-4 text-fg-tertiary">
        A token acts as you, with your access, for scripts and other agents: send it as{' '}
        <code className="font-mono text-micro">Authorization: Bearer …</code>. The same token works for the API, the live socket
        and the MCP server at <code className="font-mono text-micro">/mcp</code>. To set up Claude Code or another agent, see{' '}
        <NavLink to="/settings/agent" className="text-brand hover:underline">
          Connect an agent
        </NavLink>
        .
      </p>
      {created && (
        <div className="mb-4 rounded-xl border border-brand/50 bg-brand/10 p-3" role="status">
          <div className="mb-2 text-mini text-foreground">
            New token{created.name ? ` “${created.name}”` : ''}: copy it now, it won't be shown again.
          </div>
          <div className="flex items-center gap-2">
            <code
              className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1 font-mono text-micro"
              data-testid="new-token"
            >
              {created.token}
            </code>
            <Button size="sm" variant="secondary" onClick={() => copy(created.token, 'Token')}>
              <Copy /> Copy
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
              Done
            </Button>
          </div>
        </div>
      )}
      <div className="rounded-xl border">
        {!tokens.length && <div className="px-3 py-4 text-fg-tertiary">No tokens yet.</div>}
        {tokens.map((t) => (
          <div key={t.id} className="flex h-10 items-center gap-3 border-b px-3 last:border-0">
            <Ticket className={cn('size-3.5', t.revoked ? 'text-fg-quaternary' : 'text-fg-tertiary')} />
            <span className={cn('min-w-0 truncate', t.revoked ? 'text-fg-quaternary line-through' : 'text-fg-secondary')}>
              {t.name ?? 'Unnamed token'}
            </span>
            <span className="font-mono text-micro text-fg-quaternary">{t.id}</span>
            <span className="ml-auto text-micro text-fg-quaternary">
              {t.revoked
                ? 'revoked'
                : timeAgo(t.createdAt) === 'now'
                  ? 'created just now'
                  : `created ${timeAgo(t.createdAt)} ago`}
            </span>
            {!t.revoked && (
              <Button
                variant="ghost"
                size="sm"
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
      </div>
      <SectionTitle className="mt-6 mb-2">New token</SectionTitle>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="What it's for, e.g. laptop"
          className="w-64"
          aria-label="Token name"
          onKeyDown={(e) => {
            if (e.key === 'Enter') create()
          }}
        />
        <Button size="sm" onClick={create}>
          Create token
        </Button>
      </div>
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
    <div className="mt-8" data-testid="connected-apps">
      <div className="mb-2 flex items-center gap-3">
        <SectionTitle>Connected apps</SectionTitle>
        {admin && (
          <div className="ml-auto flex items-center gap-2 text-micro text-fg-tertiary">
            <Switch checked={all} onCheckedChange={setAll} aria-label="Everyone's apps" />
            Everyone's
          </div>
        )}
      </div>
      <p className="mb-3 text-fg-tertiary">
        Apps that signed in with OAuth to act as {all ? 'people' : 'you'} on the MCP server. Disconnecting one stops it at once;
        it can sign in again only if {all ? 'its person approves' : 'you approve'} it again.
      </p>
      <div className="rounded-xl border">
        {!list.loading && !apps.length && <div className="px-3 py-4 text-fg-tertiary">No apps connected.</div>}
        {apps.map((x) => (
          <div key={x.id} className="flex h-10 items-center gap-3 border-b px-3 last:border-0">
            <Bot className="size-3.5 text-fg-tertiary" />
            <span className="min-w-0 truncate text-fg-secondary">{x.clientName}</span>
            <span className="font-mono text-micro text-fg-quaternary">{x.redirectHost}</span>
            {x.resource === 'admin' && <span className="text-micro text-fg-tertiary">admin</span>}
            {all && <span className="text-micro text-fg-tertiary">{x.contactName ?? x.contactId}</span>}
            <span className="ml-auto text-micro text-fg-quaternary">
              {x.lastUsedAt ? `used ${agoPhrase(x.lastUsedAt)}` : 'not used yet'}
            </span>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Disconnect ${x.clientName}`}
              onClick={async () => {
                await api.revokeConnectedApp(x.id)
                toast(`${x.clientName} disconnected`, { description: 'Its tokens stop working right away.' })
                list.reload()
              }}
            >
              Disconnect
            </Button>
          </div>
        ))}
      </div>
    </div>
  )
}

const ACCESS: Access[] = ['viewer', 'member', 'admin']

/** People's access, and one-time sign-in links to hand out (admins). */
function People() {
  const api = useApi()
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
  if (!list.data) return <LoadingRows />
  return (
    <div className="max-w-[760px]" data-testid="people">
      <p className="mb-4 text-fg-tertiary">
        Viewers read, members also chat, steer their own work and edit knowledge, admins manage everything here. A sign-in link
        works once, for 15 minutes. AI employees never sign in.
      </p>
      {link && (
        <div className="mb-4 rounded-xl border border-brand/50 bg-brand/10 p-3" role="status">
          <div className="mb-2 text-mini text-foreground">Sign-in link for {link.name}: send it to them privately.</div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1 font-mono text-micro">
              {link.url}
            </code>
            <Button size="sm" variant="secondary" onClick={() => copy(link.url, 'Link')}>
              <Copy /> Copy
            </Button>
          </div>
        </div>
      )}
      <div className="rounded-xl border">
        {list.data.items.map((c) => (
          <div key={c.id} className="flex h-11 items-center gap-3 border-b px-3 last:border-0">
            <PersonAvatar name={c.data.name} className="size-5" />
            <span className="min-w-0 truncate text-fg-secondary">{c.data.name}</span>
            <span className="hidden truncate text-micro text-fg-quaternary sm:inline">{c.data.email}</span>
            <select
              value={c.data.access ?? 'viewer'}
              aria-label={`Access of ${c.data.name}`}
              className="ml-auto h-7 rounded-md border bg-transparent px-2 text-mini"
              onChange={async (e) => {
                await api.updateRecord('contact', c.id, { access: e.target.value }, c.version)
                toast(`${c.data.name} is now a ${e.target.value}`)
                list.reload()
              }}
            >
              {ACCESS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Sign-in link for ${c.data.name}`}
              onClick={async () => {
                const l = await api.createLoginLink({ contactId: c.id })
                setLink({ name: c.data.name, url: l.url })
              }}
            >
              <Link2 /> Sign-in link
            </Button>
          </div>
        ))}
      </div>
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
  // On a phone the section row scrolls sideways: keep the open section in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again when the open section changes
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [section])
  // Triggers used to have a section here too: there is one place for them now.
  if (section === 'triggers') return <Navigate to="/triggers" replace />
  return (
    <Page title="Settings" icon={<Settings />} className="flex flex-col md:flex-row">
      {/* Grouped on wide screens; one row that scrolls sideways on a phone, so the section itself stays in view. */}
      <nav
        className="flex shrink-0 gap-0.5 overflow-x-auto border-b p-2 [scrollbar-width:none] md:block md:w-52 md:overflow-y-auto md:border-r md:border-b-0"
        aria-label="Settings"
        ref={nav}
      >
        {sections.map((s, i) => (
          <Fragment key={s.key}>
            {(i === 0 || sections[i - 1]!.group !== s.group) && sections.length > 3 && (
              <div className={cn('hidden px-2 pb-1 text-micro text-fg-quaternary md:block', i > 0 && 'pt-3')}>{s.group}</div>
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
      <div className="min-w-0 flex-1 overflow-auto px-4 py-6 md:px-8">
        <h2 className="mb-5 text-title2 font-semibold" data-assistant-target={`settings-${section}`}>
          {current?.label}
        </h2>
        {!allowed && <EmptyState text="Only admins can see this." />}
        {allowed && section === 'employees' && <Employees />}
        {allowed && section === 'secrets' && <Secrets />}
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
    </Page>
  )
}
