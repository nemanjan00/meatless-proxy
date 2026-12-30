import type { ApiRecord, AppDetail, CapturedSecretInfo, EmployeeData, SecretInfo, SecretScope } from '@mp/api'
import { Boxes, Check, ChevronRight, KeyRound, Pencil, Plus, Search, Server, Terminal, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { CardRow } from '@/components/card-row.tsx'
import { EmptyState, LoadingRows } from '@/components/empty.tsx'
import { FormSelect } from '@/components/form-select.tsx'
import { ConfirmDialog } from '@/components/knowledge-ui.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { RowActions } from '@/components/row-actions.tsx'
import { SettingsCard, SettingsSection } from '@/components/settings-ui.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useApi, useLiveReload, useLoad } from '@/lib/api.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { agoPhrase, formatDateTime, pluralize } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

/** What the scope filter shows. */
type Group = 'all' | 'company' | 'employees' | 'projects' | 'apps' | 'integrations'
const GROUPS: { key: Group; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'company', label: 'Company-wide' },
  { key: 'employees', label: 'Per employee' },
  { key: 'projects', label: 'Projects and tools' },
  { key: 'apps', label: 'Apps' },
  { key: 'integrations', label: 'Integrations' },
]

/** The credentials the integrations read, by name (set up on an employee's page). */
const INTEGRATION_SECRETS: Record<string, string> = {
  SLACK_BOT_TOKEN: 'Slack',
  SLACK_SIGNING_SECRET: 'Slack',
  TELEGRAM_BOT_TOKEN: 'Telegram',
  TELEGRAM_WEBHOOK_SECRET: 'Telegram',
  WHATSAPP_PHONE_NUMBER_ID: 'WhatsApp',
  WHATSAPP_ACCESS_TOKEN: 'WhatsApp',
  WHATSAPP_APP_SECRET: 'WhatsApp',
  WHATSAPP_BUSINESS_ACCOUNT_ID: 'WhatsApp',
  GITLAB_TOKEN: 'GitLab',
  GITLAB_WEBHOOK_SECRET: 'GitLab',
  GITLAB_HOOKS_TOKEN: 'GitLab',
  GITHUB_TOKEN: 'GitHub',
  GITHUB_WEBHOOK_SECRET: 'GitHub',
  GITHUB_HOOKS_TOKEN: 'GitHub',
  LINEAR_API_KEY: 'Linear',
  LINEAR_TOKEN: 'Linear',
  LINEAR_WEBHOOK_SECRET: 'Linear',
}

/** Which integration (or MCP server) reads a secret, by its name; undefined for the rest. */
export function integrationOf(name: string): string | undefined {
  if (INTEGRATION_SECRETS[name]) return INTEGRATION_SECRETS[name]
  const mcp = /^MCP_([A-Z0-9_]+?)_(TOKEN|KEY|SECRET|AUTH|HEADER|CLIENT_SECRET)$/.exec(name)
  return mcp ? `MCP: ${mcp[1]!.toLowerCase().replace(/_/g, '-')}` : undefined
}

const keyOf = (s: { name: string; scope: SecretScope }) => `${s.name}|${s.scope.type}|${s.scope.id ?? ''}`
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A chip saying where a secret is used. */
function UseChip({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span
      className="inline-flex h-5 max-w-full items-center gap-1 rounded-full border bg-level-1 px-1.5 text-tiny text-fg-tertiary [&_svg]:size-3"
      title={title}
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  )
}

/**
 * Settings → Secrets (docs/spec.md "Secrets"): grouped by who may use them — keys pasted in chat first (they
 * wait for a decision), then company-wide, one group per employee (with the names it may set in its
 * environments), projects and tools, and the integrations' own credentials. Names only, never values.
 */
export function SecretsSettings() {
  const api = useApi()
  const mobile = useIsMobile()
  const { employees, name: employeeName } = useEmployees()
  const list = useLoad((a) => a.secrets(), [])
  useLiveReload(['records:secret'], list.reload)
  const projects = useLoad((a) => a.listRecords<{ name: string }>('project', { limit: 500 }), [])
  const { uses: appUses, apps } = useAppSecretUses()
  const [q, setQ] = useState('')
  const [group, setGroup] = useState<Group>('all')
  const [editing, setEditing] = useState<{ name: string; scope: SecretScope } | 'new' | null>(null)
  const [deleting, setDeleting] = useState<SecretInfo | null>(null)
  const projectName = (id: string) => projects.data?.items.find((p) => p.id === id)?.data.name ?? 'A project'
  const needle = q.trim().toLowerCase()
  const secrets = (list.data ?? []).filter((s) => !needle || s.name.toLowerCase().includes(needle))
  /** Names each employee may set in its environments (and apps). */
  const envAllowed = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const e of employees) for (const n of e.data.envSecrets ?? []) m.set(n, [...(m.get(n) ?? []), e.data.name])
    return m
  }, [employees])

  const integration = secrets.filter((s) => integrationOf(s.name))
  const rest = secrets.filter((s) => !integrationOf(s.name))
  const company = rest.filter((s) => s.scope.type === 'global')
  const perEmployee = rest.filter((s) => s.scope.type === 'employee')
  const other = rest.filter((s) => s.scope.type === 'project' || s.scope.type === 'tool')
  const show = (g: Group) => group === 'all' || group === g
  const appVars = apps
    .map((a) => ({ a, vars: (a.configSecrets ?? []).filter((v) => !needle || v.name.toLowerCase().includes(needle)) }))
    .filter((x) => x.vars.length)

  const uses = (s: SecretInfo) => {
    const chips: ReactNode[] = []
    const i = integrationOf(s.name)
    if (i)
      chips.push(
        <UseChip key="i" icon={i.startsWith('MCP') ? <Server /> : <KeyRound />} title="Read by this integration">
          {i}
        </UseChip>,
      )
    const env = envAllowed.get(s.name)
    if (env?.length)
      chips.push(
        <UseChip key="e" icon={<Terminal />} title={`Allowed in the environments of ${env.join(', ')}`}>
          {env.length === 1 ? `${env[0]}’s environments` : `${pluralize(env.length, 'employee')}’ environments`}
        </UseChip>,
      )
    const apps = appUses.get(s.name)
    if (apps?.length)
      chips.push(
        <UseChip key="a" icon={<Boxes />} title={`Read by ${apps.join(', ')}`}>
          {apps.length === 1 ? apps[0] : pluralize(apps.length, 'app')}
        </UseChip>,
      )
    return chips
  }
  const scopeText = (s: SecretScope) =>
    s.type === 'global'
      ? 'Every employee'
      : s.type === 'employee'
        ? employeeName(s.id ?? '')
        : s.type === 'project'
          ? `Project · ${projectName(s.id ?? '')}`
          : `Tool · ${s.id}`
  const used = (s: SecretInfo) =>
    s.lastUsedAt ? `used ${agoPhrase(s.lastUsedAt)}${s.uses ? ` · ${pluralize(s.uses, 'use')}` : ''}` : 'never used'

  const row = (s: SecretInfo, opts: { scope?: boolean } = {}) => {
    const actions = (
      <RowActions
        menu
        label={`Actions for ${s.name}`}
        actions={[
          { label: 'Replace value', icon: <Pencil />, onSelect: () => setEditing({ name: s.name, scope: s.scope }) },
          { label: 'Delete', icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(s) },
        ]}
      />
    )
    const chips = uses(s)
    if (mobile)
      return (
        <CardRow
          key={keyOf(s)}
          testId="secret-row"
          icon={<KeyRound />}
          title={<span className="font-mono text-micro text-foreground">{s.name}</span>}
          trailing={actions}
          meta={[
            opts.scope ? scopeText(s.scope) : null,
            chips.length ? (
              <span key="c" className="flex flex-wrap gap-1">
                {chips}
              </span>
            ) : null,
            `set ${agoPhrase(s.updatedAt)} · ${used(s)}`,
          ]}
        />
      )
    return (
      <div key={keyOf(s)} className="flex min-h-11 min-w-0 items-center gap-3 px-4 py-2" data-testid="secret-row">
        <KeyRound className="size-3.5 shrink-0 text-fg-tertiary" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate font-mono text-micro text-foreground">{s.name}</span>
            {opts.scope && <span className="truncate text-micro text-fg-tertiary">{scopeText(s.scope)}</span>}
            {chips}
          </span>
        </div>
        <span
          className="hidden w-44 shrink-0 text-right text-micro text-fg-quaternary sm:block"
          title={`Set ${formatDateTime(s.updatedAt)}${s.lastUsedAt ? ` · last used ${formatDateTime(s.lastUsedAt)}` : ''}`}
        >
          {used(s)}
        </span>
        {actions}
      </div>
    )
  }
  const rows = (items: SecretInfo[], opts?: { scope?: boolean }) =>
    mobile ? (
      <div className="flex flex-col gap-2">{items.map((s) => row(s, opts))}</div>
    ) : (
      <SettingsCard>{items.map((s) => row(s, opts))}</SettingsCard>
    )

  const employeeGroups = employees
    .map((e) => ({ e, items: perEmployee.filter((s) => s.scope.id === e.id) }))
    .filter((g) => g.items.length || (g.e.data.envSecrets ?? []).length)
  const nothing =
    !!list.data &&
    !(
      (show('company') && company.length) ||
      (show('employees') && perEmployee.length) ||
      (show('projects') && other.length) ||
      (show('apps') && appVars.length) ||
      (show('integrations') && integration.length)
    )

  return (
    <div className="flex flex-col gap-8" data-testid="secrets">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:max-w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search by name"
              aria-label="Search secrets"
              className="h-7 pl-7 text-mini"
            />
          </div>
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => setEditing('new')}>
            <Plus /> Add secret
          </Button>
        </div>
        <fieldset className="m-0 flex min-w-0 gap-1 overflow-x-auto border-0 p-0 [scrollbar-width:none]" aria-label="Scope">
          {GROUPS.map((g) => (
            <button
              key={g.key}
              type="button"
              aria-pressed={group === g.key}
              onClick={() => setGroup(g.key)}
              className={cn(
                'h-7 shrink-0 rounded-full border px-3 text-micro text-fg-tertiary hover:text-foreground',
                group === g.key && 'border-transparent bg-secondary text-foreground',
              )}
            >
              {g.label}
            </button>
          ))}
        </fieldset>
      </div>

      {(group === 'all' || group === 'employees') && <PastedKeys onKept={list.reload} />}

      {!list.data ? (
        <LoadingRows rows={4} />
      ) : nothing ? (
        <EmptyState
          text={needle ? 'No secrets match.' : 'No secrets here yet.'}
          action={
            !needle && (
              <Button size="sm" onClick={() => setEditing('new')}>
                <Plus /> Add secret
              </Button>
            )
          }
        />
      ) : (
        <>
          {show('company') && company.length > 0 && (
            <SettingsSection
              title="Company-wide"
              description="Every employee can use these in its tools. They reach an environment or an app only when it lists them."
              testId="secrets-company"
            >
              {rows(company)}
            </SettingsSection>
          )}
          {show('employees') && employeeGroups.length > 0 && (
            <SettingsSection
              title="Per employee"
              description="Only that employee uses them. The names it may set in its environments are listed with it; it never sees the values."
              testId="secrets-employees"
            >
              <div className="flex flex-col gap-2">
                {employeeGroups.map(({ e, items }) => (
                  <EmployeeGroup key={e.id} employee={e} count={items.length} open={!!needle || employeeGroups.length <= 3}>
                    {items.length ? (
                      mobile ? (
                        <div className="flex flex-col gap-2 p-2">{items.map((s) => row(s))}</div>
                      ) : (
                        <div className="divide-y">{items.map((s) => row(s))}</div>
                      )
                    ) : (
                      <p className="px-4 py-3 text-micro text-fg-tertiary">No secrets of its own.</p>
                    )}
                  </EmployeeGroup>
                ))}
              </div>
            </SettingsSection>
          )}
          {show('projects') && other.length > 0 && (
            <SettingsSection
              title="Projects and tools"
              description="Used only in work on that project, or only by that tool."
              testId="secrets-projects"
            >
              {rows(other, { scope: true })}
            </SettingsSection>
          )}
          {show('apps') && appVars.length > 0 && (
            <SettingsSection
              title="Apps"
              description="Each app’s own secret config vars, kept for that app only. Change them on the app’s settings."
              testId="secrets-apps"
            >
              <SettingsCard>
                {appVars.map(({ a, vars }) => (
                  <Link
                    key={a.id}
                    to={`/apps/${a.name}?tab=settings`}
                    className="flex min-h-11 min-w-0 items-center gap-3 px-4 py-2 hover:bg-[var(--bg-tertiary)]"
                    data-testid="secrets-app"
                  >
                    <Boxes className="size-3.5 shrink-0 text-fg-tertiary" />
                    <span className="w-36 shrink-0 truncate text-mini text-foreground">{a.name}</span>
                    <span className="flex min-w-0 flex-1 flex-wrap gap-1">
                      {vars.map((v) => (
                        <code
                          key={v.name}
                          className={cn(
                            'rounded bg-level-2 px-1 font-mono text-tiny text-fg-secondary',
                            v.status === 'pending' && 'bg-[#fc7840]/15 text-[#fc7840]',
                          )}
                          title={v.status === 'pending' ? 'An employee set it: waiting to be allowed' : undefined}
                        >
                          {v.name}
                        </code>
                      ))}
                    </span>
                    {vars.some((v) => v.status === 'pending') && (
                      <span className="shrink-0 text-micro text-[#fc7840]">
                        {pluralize(vars.filter((v) => v.status === 'pending').length, 'waits', 'wait')} for you
                      </span>
                    )}
                    <ChevronRight className="size-3.5 shrink-0 text-fg-quaternary" />
                  </Link>
                ))}
              </SettingsCard>
            </SettingsSection>
          )}
          {show('integrations') && integration.length > 0 && (
            <SettingsSection
              title="Integrations"
              description={
                <>
                  Credentials Slack, GitLab, GitHub, Linear, Telegram, WhatsApp and MCP servers sign in with. Set them up on each
                  employee’s page, with the guided setup; replace one here when it’s rotated.
                </>
              }
              testId="secrets-integrations"
            >
              {rows(integration, { scope: true })}
            </SettingsSection>
          )}
        </>
      )}
      <p className="text-micro text-fg-quaternary">
        Values are injected into tool calls at the moment they run, like environment variables. Nobody can read one back: not the
        model, not the history, not this page.
      </p>
      <SecretDialog
        target={editing}
        onOpenChange={(o) => !o && setEditing(null)}
        onSaved={() => {
          setEditing(null)
          list.reload()
        }}
        employees={employees}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'the secret'}?`}
        description={`${deleting ? scopeText(deleting.scope) : ''}: whatever uses it stops working until it’s set again.`}
        confirm="Delete"
        onConfirm={async () => {
          if (!deleting) return
          try {
            await api.deleteSecret(deleting.name, deleting.scope)
            toast(`${deleting.name} deleted`)
          } catch (e) {
            toast.error(errText(e))
          }
          setDeleting(null)
          list.reload()
        }}
      />
    </div>
  )
}

/** One employee's secrets, folded: its avatar, name, how many, and the names allowed in its environments. */
function EmployeeGroup({
  employee: e,
  count,
  open: initial,
  children,
}: {
  employee: ApiRecord<EmployeeData>
  count: number
  open: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(initial)
  useEffect(() => setOpen(initial), [initial])
  const allowed = e.data.envSecrets ?? []
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="overflow-hidden rounded-xl border bg-card"
      data-testid="secrets-employee"
    >
      <CollapsibleTrigger className="flex min-h-11 w-full min-w-0 items-center gap-2.5 px-4 py-2 text-left hover:bg-[var(--bg-tertiary)]">
        <ChevronRight className={cn('size-3.5 shrink-0 text-fg-quaternary transition-transform', open && 'rotate-90')} />
        <EmployeeAvatar name={e.data.name} id={e.id} className="size-5" />
        <span className="min-w-0 truncate text-mini text-foreground">{e.data.name}</span>
        <span className="text-micro text-fg-quaternary tabular-nums">{count}</span>
        {allowed.length > 0 && (
          <span className="ml-auto hidden min-w-0 truncate text-micro text-fg-tertiary sm:inline">
            {pluralize(allowed.length, 'name')} allowed in its environments
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t">
        {children}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t bg-level-1 px-4 py-2 text-micro text-fg-tertiary">
          <Terminal className="size-3 shrink-0" />
          {allowed.length ? (
            <>
              <span>Its environments and apps may use</span>
              {allowed.map((n) => (
                <code key={n} className="rounded bg-level-3 px-1 font-mono text-tiny text-fg-secondary">
                  {n}
                </code>
              ))}
            </>
          ) : (
            <span>Its environments get no secrets.</span>
          )}
          <Link to={`/settings/employees?employee=${e.id}`} className="ml-auto text-[#828fff] hover:underline">
            Change
          </Link>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Which app reads which secret name: from each app's settings (names only). Empty while it loads or without apps. */
function useAppSecretUses(): { uses: Map<string, string[]>; apps: AppDetail[] } {
  const apps = useLoad(async (a) => {
    const list = await a.listApps().catch(() => [])
    const details = await Promise.all(list.slice(0, 50).map((x) => a.app(x.id).catch(() => null)))
    return details.filter((d) => d !== null)
  }, [])
  return useMemo(() => {
    const m = new Map<string, string[]>()
    for (const d of apps.data ?? []) for (const n of d.secrets ?? []) m.set(n, [...(m.get(n) ?? []), d.name])
    return { uses: m, apps: apps.data ?? [] }
  }, [apps.data])
}

/** Add a secret, or replace one's value (its name and scope fixed). The value is write-only. */
function SecretDialog({
  target,
  onOpenChange,
  onSaved,
  employees,
}: {
  target: { name: string; scope: SecretScope } | 'new' | null
  onOpenChange(o: boolean): void
  onSaved(): void
  employees: ApiRecord<EmployeeData>[]
}) {
  const api = useApi()
  const replacing = target && target !== 'new' ? target : null
  const [name, setName] = useState('')
  const [scope, setScope] = useState<SecretScope['type']>('global')
  const [id, setId] = useState('')
  const [projectLabel, setProjectLabel] = useState('')
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: resets each time the dialog opens
  useEffect(() => {
    setName(replacing?.name ?? '')
    setScope(replacing?.scope.type ?? 'global')
    setId(replacing?.scope.id ?? '')
    setProjectLabel('')
    setValue('')
  }, [target])
  const validName = /^[A-Z_][A-Z0-9_]*$/.test(name.trim())
  const ready = validName && !!value && (scope === 'global' || !!id)
  const save = async () => {
    if (!ready) return
    setSaving(true)
    try {
      await api.putSecret(name.trim(), value, scope === 'global' ? { type: 'global' } : { type: scope, id })
      toast(`${name.trim()} saved`, { description: 'The value is write-only and never shown again.' })
      onSaved()
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open={!!target} onOpenChange={onOpenChange}>
      <DialogContent className="gap-5 sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="text-title1">{replacing ? `Replace ${replacing.name}` : 'Add a secret'}</DialogTitle>
          <DialogDescription className="text-mini text-fg-tertiary">
            {replacing
              ? 'The new value takes over at the next tool call. The old one is gone.'
              : 'A key, token or password the employees use by name. Nobody can read it back once it’s saved.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          {!replacing && (
            <>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="secret-name" className="text-mini text-foreground">
                  Name
                </label>
                <Input
                  id="secret-name"
                  value={name}
                  onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
                  placeholder="e.g. STRIPE_API_KEY"
                  className="font-mono text-micro"
                  aria-label="Secret name"
                  autoFocus
                />
                <span className="text-micro text-fg-tertiary">
                  How employees and apps ask for it. The same name in a narrower scope wins.
                </span>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-mini text-foreground">Who can use it</span>
                <div className="grid gap-2 sm:grid-cols-2">
                  <FormSelect
                    label="Scope"
                    value={scope}
                    onChange={(v) => {
                      setScope(v)
                      setId('')
                    }}
                    options={[
                      { value: 'global', label: 'Every employee' },
                      { value: 'employee', label: 'One employee' },
                      { value: 'project', label: 'Work on one project' },
                      { value: 'tool', label: 'One tool' },
                    ]}
                  />
                  {scope === 'employee' && (
                    <FormSelect
                      label="Employee"
                      value={id}
                      placeholder="Pick an employee"
                      onChange={setId}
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
                  )}
                  {scope === 'project' &&
                    (id ? (
                      <button
                        type="button"
                        onClick={() => setId('')}
                        className="h-8 truncate rounded-md border px-2 text-left text-mini"
                        title="Change project"
                      >
                        {projectLabel || 'A project'}
                      </button>
                    ) : (
                      <RecordPicker
                        kinds={['project']}
                        placeholder="Project…"
                        onPick={(o) => {
                          setProjectLabel(o.label)
                          setId(o.id)
                        }}
                      />
                    ))}
                  {scope === 'tool' && (
                    <Input
                      value={id}
                      onChange={(e) => setId(e.target.value)}
                      placeholder="A tool, e.g. containers.run"
                      className="font-mono text-micro"
                      aria-label="Tool"
                    />
                  )}
                </div>
              </div>
            </>
          )}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="secret-value" className="text-mini text-foreground">
              Value
            </label>
            <Input
              id="secret-value"
              type="password"
              autoComplete="off"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Paste it here"
              aria-label="Secret value"
              autoFocus={!!replacing}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!ready || saving}>
              Save secret
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Keys people pasted into messages (docs/spec.md "Keys pasted into messages"): saved as pending secrets, usable only
 * on the sender's behalf until an admin keeps one for the employee or deletes it. Highlighted while any wait.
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
  const where = (c: CapturedSecretInfo) =>
    c.source === 'chat' ? 'harness chat' : (c.source.replace(/^integration:/, '').replace(/^./, (x) => x.toUpperCase()) ?? '')
  const keep = async (c: CapturedSecretInfo, employeeId?: string) => {
    try {
      const kept = await api.keepCapturedSecret(c.id, employeeId ? { employeeId } : {})
      toast(`${kept.keptAs} kept`, { description: 'Now a secret of the employee, allowed in its environments.' })
      list.reload()
      onKept()
    } catch (e) {
      toast.error(errText(e))
    }
  }
  return (
    <SettingsSection
      title={
        <span className="flex items-center gap-2">
          Pasted in chat
          {pending.length > 0 && (
            <span className="rounded-full bg-[#fc7840]/15 px-1.5 text-tiny font-medium text-[#fc7840] tabular-nums">
              {pending.length} waiting
            </span>
          )}
        </span>
      }
      description="Keys people pasted into messages, taken out and saved. Until you keep one, the employee uses it only for the person who sent it."
      testId="pasted-keys"
    >
      <SettingsCard className={cn(pending.length > 0 && 'border-[#fc7840]/40')}>
        {pending.map((c) => (
          <div key={c.id} className="flex min-h-12 min-w-0 flex-wrap items-center gap-3 px-4 py-2" data-testid="pasted-key">
            <KeyRound className="size-3.5 shrink-0 text-[#fc7840]" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate font-mono text-micro text-foreground">{c.name}</span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-micro text-fg-tertiary">
                {c.contactName && <PersonAvatar name={c.contactName} contactId={c.contactId ?? undefined} className="size-3.5" />}
                <span>{c.contactName ?? 'Someone unknown'}</span>
                <span aria-hidden>·</span>
                <span>{where(c)}</span>
                {c.employeeName && (
                  <>
                    <span aria-hidden>→</span>
                    <span>{c.employeeName}</span>
                  </>
                )}
                <span aria-hidden>·</span>
                <span title={formatDateTime(c.createdAt)}>{agoPhrase(c.createdAt)}</span>
              </span>
              {c.shared && <span className="text-micro text-[#fc7840]">Posted where others could read it: rotate it.</span>}
            </span>
            <div className="flex w-full items-center justify-end gap-2 pl-6 sm:w-auto sm:pl-0">
              {c.employeeId ? (
                <Button size="sm" variant="outline" onClick={() => keep(c)} aria-label={`Keep ${c.name}`}>
                  <Check /> Keep for {c.employeeName ?? 'the employee'}
                </Button>
              ) : (
                <FormSelect
                  label={`Keep ${c.name} for`}
                  className="w-44"
                  value={'' as string}
                  placeholder="Keep for…"
                  onChange={(v) => keep(c, v)}
                  options={[{ value: '', label: 'Keep for…' }, ...employees.map((e) => ({ value: e.id, label: e.data.name }))]}
                />
              )}
              <RowActions
                label={`Actions for ${c.name}`}
                actions={[{ label: 'Delete', icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(c) }]}
              />
            </div>
          </div>
        ))}
        {decided.map((c) => (
          <div key={c.id} className="flex min-h-9 min-w-0 items-center gap-3 px-4 py-1.5 text-fg-quaternary">
            <KeyRound className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-micro">
              <span className="font-mono">{c.keptAs ?? c.name}</span> ·{' '}
              {c.status === 'kept' ? `kept${c.decidedAt ? ` ${agoPhrase(c.decidedAt)}` : ''}` : 'deleted'} ·{' '}
              {c.contactName ?? 'someone unknown'}
            </span>
          </div>
        ))}
      </SettingsCard>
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
    </SettingsSection>
  )
}
