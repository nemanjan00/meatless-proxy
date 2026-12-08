import type { AppDetail, AppLogs, AppReleaseView, AppSqlResult, AppStatusView, AppSummary } from '@mp/api'
import {
  Boxes,
  ChevronDown,
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  LayoutGrid,
  List,
  Moon,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  Settings2,
  Trash2,
  WrapText,
  X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AccessLabel } from '@/components/artifacts.tsx'
import { AppIcon, APP_STATUS, AppStatus, AppThumb, lastUsed, NoMaintainers, OpenAppButton } from '@/components/apps.tsx'
import { CardRow } from '@/components/card-row.tsx'
import { copyText, CopyButton } from '@/components/copy.tsx'
import { type DataColumn, DataTable } from '@/components/data-table.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { FilterBar } from '@/components/filter-bar.tsx'
import { ANY, BarSelect, ConfirmDialog } from '@/components/knowledge-ui.tsx'
import { Page } from '@/components/page.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { RowActions } from '@/components/row-actions.tsx'
import { SettingsCard, SettingsNote, SettingsRow, SettingsSection } from '@/components/settings-ui.tsx'
import { Button } from '@/components/ui/button.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { agoPhrase, formatDateTime, pluralize, timeAgo } from '@/lib/format.ts'
import { cn } from '@/lib/utils.ts'

const STATUSES: AppStatusView[] = ['running', 'sleeping', 'starting', 'deploying', 'failed', 'new']
const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'releases', label: 'Releases' },
  { key: 'logs', label: 'Logs' },
  { key: 'data', label: 'Data' },
  { key: 'settings', label: 'Settings' },
  { key: 'sharing', label: 'Sharing' },
] as const
type Tab = (typeof TABS)[number]['key']
/** How often the live log refreshes while it follows. */
const LOG_POLL_MS = 5_000

/** An app summary, with the screenshot the server may add (`thumbnailUrl`, newer servers). */
type Listed = AppSummary & { thumbnailUrl?: string }

const human = (n: number) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`)
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const authorName = (a?: string) => a?.replace(/\s*<.*>$/, '')

// ── The launcher ────────────────────────────────────────────────────────────

/**
 * Apps (`/apps`): a launcher of the apps you may open, like the Artifacts gallery: a tile opens the app in a new
 * tab, its ⋯ or name goes to the app's page. **Manage** (owners and admins) lists them as a table instead: status,
 * owner, maintainers, project, last use.
 */
export function AppsPage() {
  const [params, setParams] = useSearchParams()
  const { me, can } = useAuth()
  const mobile = useIsMobile()
  const [q, setQ] = useState('')
  const [mine, setMine] = useState(false)
  const [project, setProject] = useState(ANY)
  const [status, setStatus] = useState(ANY)
  const { data, error, loading, reload } = useLoad((api) => api.listApps(), [])
  const apps = (data ?? []) as Listed[]
  const isMine = (a: AppSummary) => !!me && a.ownerContactId === me.contactId
  const manages = can('admin') || apps.some(isMine)
  const manage = manages && params.get('view') === 'manage'
  const setView = (v: 'launcher' | 'manage') =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p)
        if (v === 'manage') next.set('view', 'manage')
        else next.delete('view')
        return next
      },
      { replace: true },
    )
  const projects = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of apps) if (a.projectId) m.set(a.projectId, a.projectName ?? 'A project')
    return [...m].sort((x, y) => x[1].localeCompare(y[1]))
  }, [apps])
  const shown = apps.filter(
    (a) =>
      (!mine || isMine(a)) &&
      (project === ANY || a.projectId === project) &&
      (!manage || status === ANY || a.status === status) &&
      (!q.trim() || `${a.name} ${a.description ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())),
  )
  const active = [mine, project !== ANY, manage && status !== ANY].filter(Boolean).length
  return (
    <Page
      title="Apps"
      icon={<Boxes />}
      actions={
        manages && (
          <fieldset className="m-0 flex shrink-0 rounded-md border p-0.5" aria-label="View">
            {(
              [
                ['launcher', 'Launcher', <LayoutGrid key="i" />],
                ['manage', 'Manage', <List key="i" />],
              ] as const
            ).map(([k, label, icon]) => (
              <button
                key={k}
                type="button"
                aria-pressed={(manage ? 'manage' : 'launcher') === k}
                onClick={() => setView(k)}
                className={cn(
                  'flex h-6 items-center gap-1.5 rounded-sm px-2 text-micro text-fg-tertiary hover:text-foreground [&_svg]:size-3.5',
                  (manage ? 'manage' : 'launcher') === k && 'bg-secondary text-foreground',
                )}
              >
                {icon}
                {!mobile && label}
                {mobile && <span className="sr-only">{label}</span>}
              </button>
            ))}
          </fieldset>
        )
      }
      filters={
        data?.length ? (
          <FilterBar
            search={
              <div className="relative w-full sm:w-56">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
                <Input
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Search apps"
                  className="h-7 pl-7 text-mini"
                  aria-label="Search apps"
                />
              </div>
            }
            active={active}
            searching={!!q.trim()}
            onClear={() => {
              setQ('')
              setMine(false)
              setProject(ANY)
              setStatus(ANY)
            }}
            end={<span className="text-micro text-fg-quaternary tabular-nums">{pluralize(shown.length, 'app')}</span>}
          >
            <fieldset className="m-0 flex shrink-0 rounded-md border p-0.5" aria-label="Whose apps">
              {(
                [
                  [false, 'All'],
                  [true, 'Mine'],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={mine === v}
                  onClick={() => setMine(v)}
                  className={cn(
                    'h-6 rounded-sm px-2 text-micro text-fg-tertiary hover:text-foreground',
                    mine === v && 'bg-secondary text-foreground',
                  )}
                >
                  {label}
                </button>
              ))}
            </fieldset>
            {projects.length > 0 && (
              <BarSelect
                label="Project"
                value={project}
                onChange={setProject}
                options={[{ value: ANY, label: 'Any project' }, ...projects.map(([id, name]) => ({ value: id, label: name }))]}
              />
            )}
            {manage && (
              <BarSelect
                label="Status"
                value={status}
                onChange={setStatus}
                options={[
                  { value: ANY, label: 'Any status' },
                  ...STATUSES.map((s) => ({ value: s, label: APP_STATUS[s].label })),
                ]}
              />
            )}
          </FilterBar>
        ) : undefined
      }
    >
      {loading && !data ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : !apps.length ? (
        <NoApps />
      ) : !shown.length ? (
        <EmptyState text={mine ? 'You don’t own any apps that match.' : 'No apps match.'} />
      ) : manage ? (
        <ManageTable apps={shown} />
      ) : (
        <ul
          className="grid grid-cols-2 gap-3 p-4 sm:px-6 lg:grid-cols-3 2xl:grid-cols-4"
          data-testid="app-list"
          aria-label="Apps"
        >
          {shown.map((a) => (
            <AppTile key={a.id} app={a} />
          ))}
        </ul>
      )}
    </Page>
  )
}

/** No apps at all: what an app is, and how to get one. */
function NoApps() {
  return (
    <div className="mx-auto flex max-w-[440px] flex-col items-center gap-3 px-6 py-20 text-center" data-testid="apps-empty">
      <span className="flex size-10 items-center justify-center rounded-xl bg-level-2 text-fg-tertiary [&_svg]:size-5">
        <Boxes />
      </span>
      <h2 className="text-title1 font-semibold text-foreground">No apps yet</h2>
      <p className="text-mini text-fg-tertiary">
        An app is a small tool with its own address that an employee builds and runs for you: a lunch poll, a form, a team
        dashboard. It sleeps when nobody uses it and wakes when someone opens it.
      </p>
      <p className="rounded-lg border bg-level-1 px-3 py-2 text-mini text-fg-secondary">
        Ask an employee: “Build us a small app where the team votes on Friday lunch.”
      </p>
    </div>
  )
}

/** A launcher tile: the picture and the name open the app (a new tab); ⋯ goes to its page. */
function AppTile({ app: a }: { app: Listed }) {
  const navigate = useNavigate()
  const page = `/apps/${a.name}`
  const body = (
    <>
      <span className="relative block border-b">
        <AppThumb app={a} />
        <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-full bg-card/90 px-1.5 py-0.5 text-tiny text-fg-secondary shadow-xs">
          <AppStatus status={a.status} label={false} className="[&_svg]:!size-3" />
          {APP_STATUS[a.status].label}
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5 pr-9">
        <span className="truncate text-mini font-medium text-foreground">{a.name}</span>
        {a.description && <span className="line-clamp-2 text-micro text-fg-tertiary">{a.description}</span>}
        <span className="mt-auto flex min-w-0 items-center gap-1.5 pt-1 text-micro text-fg-tertiary">
          {a.ownerName && <PersonAvatar name={a.ownerName} contactId={a.ownerContactId} className="size-4" />}
          <span className="min-w-0 truncate">{a.ownerName ?? 'Admins'}</span>
          <span
            className="ml-auto hidden shrink-0 text-fg-quaternary sm:inline"
            title={a.lastRequestAt ? formatDateTime(a.lastRequestAt) : undefined}
          >
            {a.lastRequestAt ? timeAgo(a.lastRequestAt) : ''}
          </span>
        </span>
      </span>
    </>
  )
  const frame =
    'group flex h-full min-w-0 flex-col overflow-hidden rounded-xl border bg-level-1 transition-quick hover:border-[var(--fg-quaternary)]'
  return (
    <li className="relative min-w-0" data-testid="app-tile">
      {a.url ? (
        <a href={a.url} target="_blank" rel="noreferrer" className={frame} aria-label={`Open ${a.name}`}>
          {body}
        </a>
      ) : (
        <Link to={page} className={frame} aria-label={`${a.name}: no address yet`}>
          {body}
        </Link>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-xs"
            variant="ghost"
            className="absolute right-1.5 bottom-2 text-fg-tertiary"
            aria-label={`More for ${a.name}`}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => navigate(page)}>
            <Settings2 /> Manage
          </DropdownMenuItem>
          {a.url && (
            <DropdownMenuItem
              onSelect={async () => {
                if (await copyText(a.url!)) toast('Address copied')
              }}
            >
              <Copy /> Copy address
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

/** Manage: every app as a row with its status, people and last use, and Open ↗. */
function ManageTable({ apps }: { apps: Listed[] }) {
  const navigate = useNavigate()
  const columns: DataColumn<Listed>[] = [
    {
      id: 'name',
      header: 'App',
      value: (a) => a.name,
      cell: (a) => (
        <span className="flex min-w-0 items-center gap-2.5">
          <AppIcon app={a} className="size-6 rounded-md text-micro" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-foreground">{a.name}</span>
            {a.description && <span className="truncate text-micro text-fg-tertiary">{a.description}</span>}
          </span>
        </span>
      ),
      className: 'max-w-[320px]',
    },
    { id: 'status', header: 'Status', value: (a) => STATUSES.indexOf(a.status), cell: (a) => <AppStatus status={a.status} /> },
    {
      id: 'owner',
      header: 'Owner',
      value: (a) => a.ownerName ?? '',
      cell: (a) =>
        a.ownerName ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <PersonAvatar name={a.ownerName} contactId={a.ownerContactId} className="size-4" />
            <span className="truncate">{a.ownerName}</span>
          </span>
        ) : (
          <span className="text-fg-tertiary">Admins</span>
        ),
    },
    {
      id: 'maintainers',
      header: 'Maintainers',
      value: (a) => a.maintainers.map((m) => m.name).join(', '),
      cell: (a) =>
        a.maintainers.length ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="flex -space-x-1">
              {a.maintainers.slice(0, 3).map((m) => (
                <EmployeeAvatar key={m.id} name={m.name} id={m.id} className="size-4 ring-1 ring-background" />
              ))}
            </span>
            <span className="truncate">{a.maintainers.map((m) => m.name).join(', ')}</span>
          </span>
        ) : (
          <NoMaintainers />
        ),
    },
    {
      id: 'project',
      header: 'Project',
      value: (a) => a.projectName ?? '',
      cell: (a) => <span className="truncate text-fg-tertiary">{a.projectName ?? '—'}</span>,
    },
    {
      id: 'used',
      header: 'Last used',
      align: 'right',
      value: (a) => a.lastRequestAt ?? '',
      cell: (a) => (
        <span className="text-fg-tertiary tabular-nums" title={a.lastRequestAt ? formatDateTime(a.lastRequestAt) : undefined}>
          {a.lastRequestAt ? timeAgo(a.lastRequestAt) : '—'}
        </span>
      ),
    },
    {
      id: 'open',
      header: '',
      sortable: false,
      align: 'right',
      value: () => 0,
      cell: (a) => <OpenAppButton app={a} />,
      className: 'w-24',
    },
  ]
  return (
    <div className="p-4 sm:px-6" data-testid="app-manage">
      <DataTable
        rows={apps}
        columns={columns}
        rowKey={(a) => a.id}
        rowTestId="app-row"
        onRowClick={(a) => navigate(`/apps/${a.name}`)}
        className="rounded-xl border"
        card={(a) => (
          <CardRow
            icon={<AppIcon app={a} className="size-4 rounded-[4px] text-[9px]" />}
            title={<span className="text-foreground">{a.name}</span>}
            trailing={<OpenAppButton app={a} iconOnly />}
            meta={[
              <AppStatus key="s" status={a.status} className="text-micro" />,
              [a.ownerName ?? 'Admins', a.maintainers.map((m) => m.name).join(', ') || 'no maintainers', lastUsed(a)].join(' · '),
            ]}
            onClick={() => navigate(`/apps/${a.name}`)}
          />
        )}
      />
    </div>
  )
}

// ── One app ─────────────────────────────────────────────────────────────────

/** One app (`/apps/:name`): what it is and who it's for, its releases, logs, database, settings and sharing. */
export function AppPage() {
  const { name = '' } = useParams()
  const api = useApi()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const tab = (TABS.some((t) => t.key === params.get('tab')) ? params.get('tab') : 'overview') as Tab
  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p)
        if (t === 'overview') next.delete('tab')
        else next.set('tab', t)
        return next
      },
      { replace: true },
    )
  const { data, error, loading, reload, setData } = useLoad((a) => a.app(name), [name])
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)

  if (loading && !data)
    return (
      <Page title="App" icon={<Boxes />}>
        <LoadingRows />
      </Page>
    )
  if (error || !data)
    return (
      <Page title="App" icon={<Boxes />}>
        {(error as { status?: number } | undefined)?.status === 404 ? (
          <EmptyState
            text="This app doesn’t exist, or it isn’t shared with you."
            action={
              <Button asChild size="sm" variant="outline">
                <Link to="/apps">All apps</Link>
              </Button>
            }
          />
        ) : (
          <ErrorState error={error ?? new Error('not found')} retry={reload} />
        )}
      </Page>
    )
  const a: AppDetail & { thumbnailUrl?: string } = data
  const act = async (what: string, fn: () => Promise<AppDetail | { app: AppDetail; ok: boolean }>) => {
    setBusy(true)
    try {
      const r = await fn()
      const next = 'app' in r ? r.app : r
      setData(next)
      if ('ok' in r && !r.ok) toast.error(`${what} failed`, { description: 'Its log in Releases says why.' })
      else toast(`${what}: done`)
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const tabs = TABS.filter((t) => a.canManage || t.key === 'overview' || t.key === 'releases')
  const shownTab = tabs.some((t) => t.key === tab) ? tab : 'overview'
  return (
    <Page
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <Link to="/apps" className="text-fg-tertiary hover:text-foreground">
            Apps
          </Link>
          <ChevronRight className="size-3.5 shrink-0 text-fg-quaternary" />
          <span className="truncate">{a.name}</span>
        </span>
      }
      icon={<Boxes />}
      actions={
        <>
          <OpenAppButton app={a} variant="outline" />
          {a.canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label="App actions" disabled={busy} data-testid="app-actions">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {a.status !== 'new' && (
                  <DropdownMenuItem
                    onSelect={() => act(a.status === 'running' ? 'Restart' : 'Start', () => api.restartApp(a.id))}
                  >
                    <Play /> {a.status === 'running' ? 'Restart' : 'Start'}
                  </DropdownMenuItem>
                )}
                {a.status === 'running' && !a.alwaysOn && (
                  <DropdownMenuItem onSelect={() => act('Sleep', () => api.sleepApp(a.id))}>
                    <Moon /> Put to sleep
                  </DropdownMenuItem>
                )}
                {a.releases.length > 0 && (
                  <DropdownMenuItem onSelect={() => act('Deploy', () => api.deployApp(a.id))}>
                    <Rocket /> Deploy again
                  </DropdownMenuItem>
                )}
                {a.url && (
                  <DropdownMenuItem
                    onSelect={async () => {
                      if (await copyText(a.url!)) toast('Address copied')
                    }}
                  >
                    <Copy /> Copy address
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setDeleting(true)} className="text-[var(--red)] focus:text-[var(--red)]">
                  <Trash2 /> Delete app…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      }
    >
      <div className="mx-auto w-full max-w-[960px] px-4 pt-6 pb-12 sm:px-8">
        <header className="flex min-w-0 items-start gap-4" data-testid="app-header">
          <AppIcon app={a} className="size-12 rounded-xl text-[22px]" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-title2 font-semibold text-foreground">{a.name}</h2>
            {a.description && <p className="mt-0.5 text-mini text-fg-secondary">{a.description}</p>}
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-micro text-fg-tertiary">
              <AppStatus status={a.status} explain className="text-micro" />
              {a.statusReason && a.status !== 'running' && <span className="truncate">{a.statusReason}</span>}
            </div>
          </div>
        </header>
        {!a.maintainers.length && (
          <SettingsNote tone="warning" className="mt-4" testId="app-no-maintainers">
            <span className="font-medium text-foreground">Nobody can deploy {a.name}.</span> It keeps running, but no employee
            maintains it.{' '}
            {a.canManage ? (
              <button type="button" className="text-[#828fff] hover:underline" onClick={() => setTab('sharing')}>
                Add a maintainer
              </button>
            ) : (
              'Its owner can add one.'
            )}
          </SettingsNote>
        )}
        <Tabs value={shownTab} onValueChange={(v) => setTab(v as Tab)} className="mt-5 gap-0">
          <TabsList
            variant="line"
            className="h-9 w-full justify-start gap-4 overflow-x-auto overflow-y-hidden border-b pb-0 [scrollbar-width:none]"
          >
            {tabs.map((t) => (
              <TabsTrigger key={t.key} value={t.key} className="flex-none px-0 text-mini">
                {t.label}
                {t.key === 'releases' && a.releases.length > 0 && (
                  <span className="text-fg-quaternary tabular-nums">{a.releases.length}</span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="overview" className="pt-6">
            <Overview app={a} onTab={setTab} />
          </TabsContent>
          <TabsContent value="releases" className="pt-6">
            <Releases
              app={a}
              busy={busy}
              onRollback={(v) => act(`Rolled back to v${v}`, () => api.rollbackApp(a.id, v))}
              onDeploy={() => act('Deploy', () => api.deployApp(a.id))}
            />
          </TabsContent>
          {a.canManage && (
            <>
              <TabsContent value="logs" className="pt-6">
                <Logs app={a} />
              </TabsContent>
              <TabsContent value="data" className="pt-6">
                <Data app={a} />
              </TabsContent>
              <TabsContent value="settings" className="pt-6">
                <AppSettings app={a} onSaved={setData} onDelete={() => setDeleting(true)} />
              </TabsContent>
              <TabsContent value="sharing" className="pt-6">
                <Sharing app={a} onSaved={setData} />
              </TabsContent>
            </>
          )}
        </Tabs>
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${a.name}?`}
        description="Its releases and its disk (/data, with its database) are deleted, and its address stops working. This can’t be undone."
        confirm="Delete app"
        onConfirm={async () => {
          try {
            await api.deleteApp(a.id)
            toast(`${a.name} deleted`)
            navigate('/apps')
          } catch (e) {
            toast.error(errText(e))
          } finally {
            setDeleting(false)
          }
        }}
      />
    </Page>
  )
}

/** A property of the side panel: a label over its value. */
function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-micro text-fg-tertiary">{label}</dt>
      <dd className="min-w-0 text-mini text-fg-secondary">{children}</dd>
    </div>
  )
}

/** A person or an employee as a small chip: avatar and name, a link for employees. */
function Chip({ name, id, kind }: { name: string; id?: string; kind: 'person' | 'employee' }) {
  const inner = (
    <>
      {kind === 'employee' ? (
        <EmployeeAvatar name={name} id={id} className="size-4" />
      ) : (
        <PersonAvatar name={name} contactId={id} className="size-4" />
      )}
      <span className="truncate">{name}</span>
    </>
  )
  const cls =
    'inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-full border bg-level-1 pr-2 pl-1 text-micro text-fg-secondary'
  if (kind === 'employee' && id)
    return (
      <Link to={`/employees/${id}`} className={cn(cls, 'hover:text-foreground')}>
        {inner}
      </Link>
    )
  return <span className={cls}>{inner}</span>
}

function Overview({ app: a, onTab }: { app: AppDetail; onTab(t: Tab): void }) {
  const current = a.releases.find((r) => r.status === 'current')
  const latest = a.releases[0]
  return (
    <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_240px]">
      <div className="flex min-w-0 flex-col gap-6">
        <SettingsSection title="Address" description={a.url ? 'Anyone it’s shared with opens it here.' : undefined}>
          {a.url ? (
            <div className="flex min-w-0 items-center gap-1 rounded-lg border bg-level-1 py-1 pr-1 pl-3">
              <a
                href={a.url}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 flex-1 truncate font-mono text-micro text-fg-secondary hover:text-foreground"
              >
                {a.url}
              </a>
              <CopyButton value={a.url} label="Copy address" />
              <OpenAppButton app={a} iconOnly />
            </div>
          ) : (
            <SettingsNote testId="app-no-address">
              <span className="font-medium text-foreground">No address yet.</span> This deployment has no apps domain, so the app
              runs but nobody can open it. An admin sets one up on the server (
              <code className="font-mono text-micro">APPS_DOMAIN</code>, a wildcard name like *.apps.example.com).
            </SettingsNote>
          )}
        </SettingsSection>
        <SettingsSection
          title="Serving"
          actions={
            a.releases.length > 0 && (
              <Button size="xs" variant="ghost" className="text-fg-tertiary" onClick={() => onTab('releases')}>
                All releases <ChevronRight />
              </Button>
            )
          }
        >
          {current ? (
            <SettingsCard>
              <ReleaseLine release={current} />
              {latest && latest.version > current.version && latest.status === 'failed' && (
                <div className="flex items-start gap-2 px-4 py-3 text-micro">
                  <AppStatus status="failed" label={false} />
                  <span className="min-w-0 text-fg-secondary">
                    v{latest.version} didn’t start, so v{current.version} kept serving.{' '}
                    <span className="text-fg-tertiary">{latest.error}</span>
                  </span>
                </div>
              )}
            </SettingsCard>
          ) : (
            <p className="rounded-lg border border-dashed px-4 py-3 text-mini text-fg-tertiary">
              {latest?.status === 'failed'
                ? `Nothing is serving: v${latest.version} didn’t start. ${latest.error ?? ''}`
                : 'Nothing yet. Its employee deploys the first release.'}
            </p>
          )}
        </SettingsSection>
        <SettingsSection title="How it runs">
          <SettingsCard>
            <SettingsRow label="Sleeps" hint={a.alwaysOn ? 'Always on: an admin turned sleeping off' : undefined}>
              <span className="text-mini text-fg-secondary">
                {a.alwaysOn ? 'Never' : `After ${pluralize(a.idleMinutes, 'idle minute')}`}
              </span>
            </SettingsRow>
            <SettingsRow label="Runs" hint={`Port ${a.port}${a.healthPath ? ` · checks ${a.healthPath}` : ''}`}>
              <span className="truncate font-mono text-micro text-fg-secondary" title={a.start}>
                {a.image ?? a.dockerfile ?? 'node:22'}
              </span>
            </SettingsRow>
            {a.deployBranch && (
              <SettingsRow
                label="Deploys on push"
                hint={
                  a.deployQueued
                    ? `${a.deployQueued.commit.slice(0, 7)} is waiting to deploy`
                    : 'Each new commit of this branch deploys a new release'
                }
              >
                <span className="truncate font-mono text-micro text-fg-secondary">{a.deployBranch}</span>
              </SettingsRow>
            )}
          </SettingsCard>
        </SettingsSection>
      </div>
      <dl className="flex min-w-0 flex-col gap-4 md:border-l md:pl-6" data-testid="app-properties">
        <Prop label="Owner">{a.ownerName ? <Chip kind="person" name={a.ownerName} id={a.ownerContactId} /> : 'Admins'}</Prop>
        <Prop label="Maintainers">
          {a.maintainers.length ? (
            <span className="flex flex-wrap gap-1">
              {a.maintainers.map((m) => (
                <Chip key={m.id} kind="employee" name={m.name} id={m.id} />
              ))}
            </span>
          ) : (
            <NoMaintainers />
          )}
        </Prop>
        {a.projectId && (
          <Prop label="Project">
            <Link to={`/projects/${a.projectId}`} className="text-[#828fff] hover:underline">
              {a.projectName ?? 'Its project'}
            </Link>
          </Prop>
        )}
        {'files' in a.source && <Prop label="Code">Files the employee wrote, no repository</Prop>}
        <Prop label="Who can open it">
          <AccessLabel access={{ ...a.access, people: 0, channels: 0 }} className="text-mini" />
        </Prop>
        <Prop label="Last used">
          <span title={a.lastRequestAt ? formatDateTime(a.lastRequestAt) : undefined}>
            {a.lastRequestAt ? agoPhrase(a.lastRequestAt) : 'Not yet'}
          </span>
        </Prop>
        <Prop label="Created">
          <span title={formatDateTime(a.createdAt)}>{agoPhrase(a.createdAt)}</span>
        </Prop>
      </dl>
    </div>
  )
}

const RELEASE_STATUS: Record<AppReleaseView['status'], { label: string; className: string; dot: string }> = {
  current: { label: 'Serving', className: 'text-[#27a644] border-[#27a644]/40 bg-[#27a644]/10', dot: 'bg-[#27a644]' },
  failed: { label: 'Failed', className: 'text-[#eb5757] border-[#eb5757]/40 bg-[#eb5757]/10', dot: 'bg-[#eb5757]' },
  building: {
    label: 'Building',
    className: 'text-[var(--status-running)] border-[var(--status-running)]/40 bg-[var(--status-running)]/10',
    dot: 'bg-[var(--status-running)]',
  },
  ready: { label: 'Ready', className: 'text-fg-secondary', dot: 'bg-[var(--fg-tertiary)]' },
  previous: { label: 'Earlier', className: 'text-fg-tertiary', dot: 'bg-[var(--fg-quaternary)]' },
}

function ReleaseBadge({ status }: { status: AppReleaseView['status'] }) {
  const s = RELEASE_STATUS[status]
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-tiny font-medium', s.className)}>
      {s.label}
    </span>
  )
}

/** A release in one or two lines: the version, what changed, who and when. */
function ReleaseLine({ release: r, trailing }: { release: AppReleaseView; trailing?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3 sm:flex-nowrap">
      <span className="mt-px w-7 shrink-0 font-mono text-micro text-fg-tertiary tabular-nums">v{r.version}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-mini text-foreground">
            {r.commitSubject ?? ('files' in r.source ? 'A snapshot of its files' : 'A release')}
          </span>
          <ReleaseBadge status={r.status} />
          {r.trigger && (
            <span
              className="inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-tiny text-fg-tertiary"
              title={`Deployed on ${r.trigger.kind === 'merge' ? 'a merge into' : 'a push to'} ${r.trigger.branch}${r.trigger.actor ? ` by ${r.trigger.actor}` : ''}`}
              data-testid="release-auto"
            >
              auto
            </span>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-micro text-fg-tertiary">
          {r.commit && <span className="font-mono">{r.commit.slice(0, 7)}</span>}
          {r.commit && <span aria-hidden>·</span>}
          {authorName(r.commitAuthor) && (
            <>
              <span>{authorName(r.commitAuthor)}</span>
              <span aria-hidden>·</span>
            </>
          )}
          {r.createdBy.name && (
            <>
              <span>{r.rollbackOf ? `rolled back by ${r.createdBy.name}` : `deployed by ${r.createdBy.name}`}</span>
              <span aria-hidden>·</span>
            </>
          )}
          <span title={formatDateTime(r.createdAt)}>{agoPhrase(r.createdAt)}</span>
          {r.size !== undefined && (
            <>
              <span aria-hidden>·</span>
              <span>{human(r.size)}</span>
            </>
          )}
        </div>
        {r.error && <p className="mt-1 text-micro text-[#eb5757]">{r.error}</p>}
      </div>
      {trailing && <div className="flex w-full justify-end sm:w-auto">{trailing}</div>}
    </div>
  )
}

function Releases({
  app: a,
  busy,
  onRollback,
  onDeploy,
}: {
  app: AppDetail
  busy: boolean
  onRollback(v: number): void
  onDeploy(): void
}) {
  const [open, setOpen] = useState<number | null>(null)
  const [rolling, setRolling] = useState<number | null>(null)
  return (
    <SettingsSection
      title="Releases"
      description="Every release is one commit (or a snapshot of its files). A release that doesn’t start never replaces the one serving."
      actions={
        a.canManage &&
        a.releases.length > 0 && (
          <Button size="sm" variant="outline" disabled={busy} onClick={onDeploy}>
            <Rocket /> Deploy again
          </Button>
        )
      }
      testId="app-releases"
    >
      {!a.releases.length ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-mini text-fg-tertiary">
          No releases yet. Its employee deploys the first one.
        </p>
      ) : (
        <SettingsCard>
          {a.releases.map((r) => (
            <div key={r.id} data-testid="app-release">
              <ReleaseLine
                release={r}
                trailing={
                  <span className="flex shrink-0 items-center gap-1">
                    {(r.status === 'failed' || a.canManage) && (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="text-fg-tertiary"
                        aria-expanded={open === r.version}
                        onClick={() => setOpen(open === r.version ? null : r.version)}
                      >
                        {open === r.version ? <ChevronDown /> : <ChevronRight />} Log
                      </Button>
                    )}
                    {a.canManage && r.status === 'previous' && (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => setRolling(r.version)}>
                        <RotateCcw /> Roll back
                      </Button>
                    )}
                  </span>
                }
              />
              {open === r.version && <ReleaseLog app={a} version={r.version} />}
            </div>
          ))}
        </SettingsCard>
      )}
      <ConfirmDialog
        open={rolling !== null}
        onOpenChange={(o) => !o && setRolling(null)}
        title={`Roll back to v${rolling ?? ''}?`}
        description="It starts that release again; once it answers, it serves in place of the current one. Its data on /data stays as it is."
        confirm="Roll back"
        destructive={false}
        onConfirm={() => {
          if (rolling !== null) onRollback(rolling)
          setRolling(null)
        }}
      />
    </SettingsSection>
  )
}

function ReleaseLog({ app: a, version }: { app: AppDetail; version: number }) {
  const { data, error, loading } = useLoad((api) => api.appLogs(a.id, { version }), [a.id, version])
  return (
    <div className="px-4 pb-3 pl-14">
      {loading && !data ? (
        <p className="text-micro text-fg-tertiary">Loading its log…</p>
      ) : error ? (
        <p className="text-micro text-[#eb5757]">Couldn’t load its log: {error.message}</p>
      ) : (
        <pre className="max-h-64 overflow-auto rounded-lg border bg-level-1 p-3 font-mono text-micro whitespace-pre-wrap text-fg-secondary">
          {data?.text || 'Nothing was printed.'}
        </pre>
      )}
    </div>
  )
}

function Logs({ app: a }: { app: AppDetail }) {
  const [source, setSource] = useState<string>('live')
  const [wrap, setWrap] = useState(true)
  const [follow, setFollow] = useState(true)
  const [filter, setFilter] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const { data, error, loading, reload } = useLoad(
    (api) => api.appLogs(a.id, source === 'live' ? { lines: 500 } : { version: Number(source) }),
    [a.id, source],
  )
  const logs: AppLogs | undefined = data
  // Live and following: fetch again every few seconds, while the tab is visible.
  useEffect(() => {
    if (source !== 'live' || !follow) return
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, LOG_POLL_MS)
    return () => clearInterval(t)
  }, [source, follow, reload])
  const lines = (logs?.text ?? '').replace(/\n$/, '').split('\n')
  const needle = filter.trim().toLowerCase()
  const shown = needle ? lines.filter((l) => l.toLowerCase().includes(needle)) : lines
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls when the text changes
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [logs?.text, follow, needle])
  return (
    <section className="flex min-w-0 flex-col gap-3" data-testid="app-logs">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <BarSelect
          label="Which log"
          value={source}
          onChange={setSource}
          options={[
            { value: 'live', label: 'Live output' },
            ...a.releases.map((r) => ({ value: String(r.version), label: `Start of v${r.version}` })),
          ]}
        />
        <div className="relative order-last min-w-0 basis-full sm:order-none sm:max-w-64 sm:flex-1 sm:basis-auto">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-quaternary" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter lines"
            className="h-7 pl-7 text-mini"
            aria-label="Filter log lines"
          />
        </div>
        <span className="ml-auto flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={wrap}
            className={cn('text-fg-tertiary', wrap && 'bg-secondary text-foreground')}
            onClick={() => setWrap(!wrap)}
          >
            <WrapText /> Wrap
          </Button>
          {source === 'live' && (
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={follow}
              className={cn('text-fg-tertiary', follow && 'bg-secondary text-foreground')}
              onClick={() => setFollow(!follow)}
            >
              <ChevronDown /> Follow
            </Button>
          )}
          <Button size="icon-xs" variant="ghost" className="text-fg-tertiary" aria-label="Refresh" onClick={reload}>
            <RefreshCw />
          </Button>
        </span>
      </div>
      {loading && !data ? (
        <LoadingRows rows={3} />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : (
        <div
          ref={box}
          className="max-h-[60svh] min-h-48 overflow-auto rounded-xl border bg-level-1 py-2 font-mono text-micro text-fg-secondary"
          data-testid="app-log-text"
        >
          {!logs?.text ? (
            <p className="px-3 py-1 font-sans text-mini text-fg-tertiary">
              {source === 'live'
                ? a.status === 'running'
                  ? 'Nothing printed yet.'
                  : `It isn’t running (${APP_STATUS[a.status].label.toLowerCase()}): its output shows here once it starts.`
                : 'Nothing was printed.'}
            </p>
          ) : !shown.length ? (
            <p className="px-3 py-1 font-sans text-mini text-fg-tertiary">No line matches.</p>
          ) : (
            shown.map((l, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no ids
                key={i}
                className={cn(
                  'px-3 leading-5 hover:bg-[var(--bg-tertiary)]',
                  wrap ? 'break-all whitespace-pre-wrap' : 'whitespace-pre',
                )}
              >
                {l || ' '}
              </div>
            ))
          )}
        </div>
      )}
      <p className="text-micro text-fg-quaternary">
        {source === 'live'
          ? `What it prints now, newest last${follow ? ', refreshed every few seconds' : ''}. Secrets are masked.`
          : 'What it printed while that release started.'}
      </p>
    </section>
  )
}

function Data({ app: a }: { app: AppDetail }) {
  const api = useApi()
  const [query, setQuery] = useState("select name from sqlite_master where type = 'table'")
  const [result, setResult] = useState<AppSqlResult | null>(null)
  const [running, setRunning] = useState(false)
  const run = async () => {
    setRunning(true)
    try {
      setResult(await api.appSql(a.id, { query }))
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setRunning(false)
    }
  }
  return (
    <SettingsSection
      title="Database"
      description="Its SQLite database on /data, read-only here: one SELECT at a time."
      testId="app-data"
    >
      <div className="overflow-hidden rounded-xl border bg-card">
        <Textarea
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void run()
          }}
          className="min-h-24 rounded-none border-0 bg-transparent font-mono text-micro shadow-none focus-visible:ring-0 dark:bg-transparent"
          aria-label="Query"
          spellCheck={false}
        />
        <div className="flex items-center gap-2 border-t px-3 py-2">
          <span className="text-micro text-fg-quaternary">⌘ Enter runs it</span>
          <Button size="sm" className="ml-auto" disabled={running} onClick={run}>
            <Play /> Run
          </Button>
        </div>
      </div>
      {result && (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-micro">
            <thead>
              <tr className="border-b bg-level-1 text-left text-fg-tertiary">
                {result.columns.map((c) => (
                  <th key={c} className="h-8 px-3 font-medium">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no ids
                <tr key={i} className="border-b last:border-0">
                  {row.map((cell, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells have no ids
                    <td key={j} className="h-8 px-3 font-mono whitespace-nowrap text-fg-secondary">
                      {cell === null ? <span className="text-fg-quaternary">null</span> : String(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="border-t px-3 py-1.5 text-micro text-fg-tertiary">
            {pluralize(result.rows.length, 'row')}
            {result.truncated ? ', cut at the row or size limit' : ''}
          </p>
        </div>
      )}
    </SettingsSection>
  )
}

/** A config variable being edited. */
type VarRow = { key: string; name: string; value: string }
let varSeq = 0
const varRows = (env: Record<string, string>): VarRow[] =>
  Object.entries(env).map(([name, value]) => ({ key: `v${varSeq++}`, name, value }))

function AppSettings({ app: a, onSaved, onDelete }: { app: AppDetail; onSaved(next: AppDetail): void; onDelete(): void }) {
  const api = useApi()
  const [description, setDescription] = useState(a.description ?? '')
  const [vars, setVars] = useState<VarRow[]>(() => varRows(a.env))
  const [secrets, setSecrets] = useState(a.secrets.join(', '))
  const [idle, setIdle] = useState(String(a.idleMinutes))
  const [memory, setMemory] = useState(String(a.limits.memoryMb))
  const [alwaysOn, setAlwaysOn] = useState(a.alwaysOn)
  const [saving, setSaving] = useState(false)
  const badName = vars.find((v) => v.name.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name.trim()))
  const save = async () => {
    setSaving(true)
    try {
      onSaved(
        await api.appSettings(a.id, {
          description: description.trim(),
          env: Object.fromEntries(vars.filter((v) => v.name.trim()).map((v) => [v.name.trim(), v.value])),
          secrets: secrets
            .split(/[\s,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          idleMinutes: Number(idle),
          limits: { memoryMb: Number(memory) },
          ...(a.canAdmin ? { alwaysOn } : {}),
        }),
      )
      toast(`${a.name} saved`, { description: 'A running app starts again with the new settings.' })
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <form
      className="flex flex-col gap-8"
      data-testid="app-settings"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <SettingsSection title="About">
        <SettingsCard>
          <SettingsRow
            label="Description"
            hint="One line under its name, in the launcher and here"
            htmlFor="app-description"
            stacked
          >
            <Input
              id="app-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What it’s for, e.g. Vote for where the team eats on Fridays"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      {'repo' in a.source && <AutoDeploy app={a} onSaved={onSaved} />}
      <SettingsSection
        title="Config vars"
        description="What it reads from its environment when it starts. A change starts a running app again."
      >
        <SettingsCard>
          <SettingsRow label="Variables" hint="Plain values its maintainers can read. Saved with Save changes." stacked>
            <div className="flex flex-col gap-1.5" data-testid="app-vars">
              {vars.map((v, i) => (
                <div key={v.key} className="flex min-w-0 items-center gap-1.5">
                  <Input
                    value={v.name}
                    onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                    placeholder="NAME"
                    aria-label="Variable name"
                    className="w-2/5 font-mono text-micro"
                  />
                  <Input
                    value={v.value}
                    onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
                    placeholder="value"
                    aria-label={`Value of ${v.name || 'the variable'}`}
                    className="min-w-0 flex-1 font-mono text-micro"
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="text-fg-tertiary"
                    aria-label={`Remove ${v.name || 'the variable'}`}
                    onClick={() => setVars(vars.filter((_, j) => j !== i))}
                  >
                    <X />
                  </Button>
                </div>
              ))}
              {!vars.length && <p className="text-micro text-fg-quaternary">None.</p>}
              {badName && (
                <p className="text-micro text-[#eb5757]">
                  “{badName.name}” can’t be a name: letters, digits and _, not starting with a digit.
                </p>
              )}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="self-start text-fg-tertiary"
                onClick={() => setVars([...vars, { key: `v${varSeq++}`, name: '', value: '' }])}
              >
                <Plus /> Add a variable
              </Button>
            </div>
          </SettingsRow>
          <SettingsRow
            label="Secret vars"
            hint="Keys and tokens for this app only: kept encrypted, never shown again. Saved at once."
            stacked
          >
            <SecretVars app={a} onSaved={onSaved} />
          </SettingsRow>
          <SettingsRow
            label="Shared secrets"
            hint="Names of company secrets it gets as variables; their values stay in Settings → Secrets"
            htmlFor="app-secrets"
            stacked
          >
            <Input
              id="app-secrets"
              value={secrets}
              onChange={(e) => setSecrets(e.target.value)}
              className="font-mono text-micro"
              placeholder="e.g. STRIPE_KEY, SLACK_WEBHOOK_URL"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Running">
        <SettingsCard>
          <SettingsRow label="Sleeps after" hint="Minutes without a visit; it wakes when someone opens it" htmlFor="app-idle">
            <span className="flex items-center gap-2">
              <Input
                id="app-idle"
                type="number"
                inputMode="numeric"
                min={1}
                value={idle}
                onChange={(e) => setIdle(e.target.value)}
                className="w-20 text-right tabular-nums"
                disabled={a.canAdmin ? alwaysOn : a.alwaysOn}
              />
              <span className="text-mini text-fg-tertiary">minutes</span>
            </span>
          </SettingsRow>
          {a.canAdmin && (
            <SettingsRow
              label="Always on"
              hint="Never sleeps, and starts again after the server restarts. Admins only."
              htmlFor="app-always-on"
            >
              <Switch id="app-always-on" checked={alwaysOn} onCheckedChange={setAlwaysOn} />
            </SettingsRow>
          )}
          <SettingsRow label="Memory" hint="It restarts if it uses more" htmlFor="app-memory">
            <span className="flex items-center gap-2">
              <Input
                id="app-memory"
                type="number"
                inputMode="numeric"
                min={64}
                step={64}
                value={memory}
                onChange={(e) => setMemory(e.target.value)}
                className="w-20 text-right tabular-nums"
              />
              <span className="text-mini text-fg-tertiary">MiB</span>
            </span>
          </SettingsRow>
          <SettingsRow label="Start command" hint="Set by its employee with each release">
            <code
              className="max-w-full truncate rounded-md bg-level-2 px-2 py-1 font-mono text-micro text-fg-secondary"
              title={a.start}
            >
              {a.start}
            </code>
          </SettingsRow>
          <SettingsRow label="Health check" hint="The path it must answer before a release serves">
            <code className="rounded-md bg-level-2 px-2 py-1 font-mono text-micro text-fg-secondary">
              {a.healthPath ?? `any answer on port ${a.port}`}
            </code>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <div className="sticky bottom-0 -mx-4 flex items-center justify-end gap-2 border-t bg-background/90 px-4 py-3 backdrop-blur sm:-mx-8 sm:px-8">
        <span className="mr-auto text-micro text-fg-quaternary">Saving starts it again if it’s running.</span>
        <Button type="submit" size="sm" disabled={saving || !!badName}>
          Save changes
        </Button>
      </div>
      <SettingsSection title="Danger zone">
        <SettingsCard className="border-[var(--red)]/40">
          <SettingsRow
            label={`Delete ${a.name}`}
            hint="Its releases, its disk and its database go, and its address stops working."
          >
            <Button type="button" size="sm" variant="outline" className="text-[var(--red)]" onClick={onDelete}>
              <Trash2 /> Delete app
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </form>
  )
}

function Sharing({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [adding, setAdding] = useState<'maintainer' | 'person' | null>(null)
  const save = async (fn: () => Promise<AppDetail>, done?: string) => {
    try {
      onSaved(await fn())
      if (done) toast(done)
    } catch (e) {
      toast.error(errText(e))
    }
  }
  const sharing = {
    contacts: a.sharing.contacts.map((c) => c.id),
    channels: a.sharing.channels.map((c) => c.id),
    ...(a.sharing.slackChannels?.length ? { slackChannels: a.sharing.slackChannels.map((c) => c.id) } : {}),
    company: a.sharing.company,
  }
  const pub = a.public
  const audience = [
    ...a.sharing.contacts.map((c) => ({ ...c, kind: 'person' as const })),
    ...a.sharing.channels.map((c) => ({ ...c, kind: 'channel' as const })),
  ]
  return (
    <div className="flex flex-col gap-8" data-testid="app-sharing">
      <SettingsSection
        title="Who can open it"
        description={`${a.ownerName ?? 'Its owner'} and admins always can. Right now: ${a.access.label}.`}
      >
        <SettingsCard>
          <SettingsRow label="Everyone signed in" hint="Anyone in the company who can sign in here" htmlFor="app-company">
            <Switch
              id="app-company"
              checked={a.sharing.company}
              onCheckedChange={(on) => save(() => api.shareApp(a.id, { ...sharing, company: on }))}
            />
          </SettingsRow>
          {!a.sharing.company && (
            <SettingsRow label="People and channels" hint="Only them, when it isn’t open to everyone" stacked>
              <div className="flex flex-col gap-2">
                {audience.length > 0 && (
                  <span className="flex flex-wrap gap-1.5">
                    {audience.map((x) => (
                      <span
                        key={x.id}
                        className="inline-flex h-6 items-center gap-1.5 rounded-full border bg-level-1 pr-1 pl-1 text-micro text-fg-secondary"
                      >
                        {x.kind === 'person' ? (
                          <PersonAvatar name={x.name} contactId={x.id} className="size-4" />
                        ) : (
                          <span className="pl-1 text-fg-tertiary">#</span>
                        )}
                        {x.name.replace(/^#/, '')}
                        <button
                          type="button"
                          aria-label={`Stop sharing with ${x.name}`}
                          className="flex size-4 items-center justify-center rounded-full text-fg-quaternary hover:bg-secondary hover:text-foreground"
                          onClick={() =>
                            save(() =>
                              api.shareApp(a.id, {
                                ...sharing,
                                contacts: sharing.contacts.filter((c) => c !== x.id),
                                channels: sharing.channels.filter((c) => c !== x.id),
                              }),
                            )
                          }
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </span>
                )}
                {(a.sharing.slackChannels?.length ?? 0) > 0 && (
                  <p className="text-micro text-fg-tertiary">
                    And the members of {pluralize(a.sharing.slackChannels!.length, 'Slack channel')}.
                  </p>
                )}
                {adding === 'person' ? (
                  <RecordPicker
                    kinds={['contact']}
                    exclude={sharing.contacts}
                    placeholder="Add a person…"
                    autoFocus
                    onCancel={() => setAdding(null)}
                    onPick={(o) => {
                      setAdding(null)
                      void save(
                        () => api.shareApp(a.id, { ...sharing, contacts: [...sharing.contacts, o.id] }),
                        `Shared with ${o.label}`,
                      )
                    }}
                  />
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="self-start text-fg-tertiary"
                    onClick={() => setAdding('person')}
                  >
                    <Plus /> Add a person
                  </Button>
                )}
              </div>
            </SettingsRow>
          )}
          {pub.enabled && (
            <SettingsRow
              label="Public"
              hint={
                pub.approvedAt
                  ? 'On: anyone with the address opens it, no sign-in'
                  : pub.requestedAt
                    ? 'Asked for: waiting for an admin to approve it'
                    : 'Anyone with the address, no sign-in. An admin approves it.'
              }
            >
              {!pub.approvedAt && !pub.requestedAt && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => save(() => api.appPublic(a.id, 'request'), 'Asked for a public address')}
                >
                  Ask for it
                </Button>
              )}
              {a.canAdmin && !pub.approvedAt && pub.requestedAt && (
                <Button size="sm" onClick={() => save(() => api.appPublic(a.id, 'approve'), 'Public now')}>
                  Approve
                </Button>
              )}
              {(pub.approvedAt || pub.requestedAt) && (
                <Button size="sm" variant="ghost" onClick={() => save(() => api.appPublic(a.id, 'revoke'), 'Not public anymore')}>
                  Turn off
                </Button>
              )}
            </SettingsRow>
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Maintainers"
        description="The employees that deploy it, read its logs and fix it. Without one, nobody can deploy it."
        testId="app-maintainers"
      >
        <SettingsCard>
          {a.maintainers.map((m) => (
            <div key={m.id} className="flex min-h-11 items-center gap-2.5 px-4 py-2">
              <EmployeeAvatar name={m.name} id={m.id} className="size-5" />
              <Link
                to={`/employees/${m.id}`}
                className="min-w-0 flex-1 truncate text-mini text-fg-secondary hover:text-foreground"
              >
                {m.name}
              </Link>
              <Button
                size="xs"
                variant="ghost"
                className="text-fg-tertiary"
                aria-label={`Remove ${m.name}`}
                onClick={() =>
                  save(() => api.appPeople(a.id, { maintainers: a.maintainers.filter((x) => x.id !== m.id).map((x) => x.id) }))
                }
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="px-4 py-2">
            {adding === 'maintainer' ? (
              <RecordPicker
                kinds={['employee']}
                exclude={a.maintainers.map((m) => m.id)}
                placeholder="Add an employee…"
                autoFocus
                onCancel={() => setAdding(null)}
                onPick={(o) => {
                  setAdding(null)
                  void save(() => api.appPeople(a.id, { maintainers: [...a.maintainers.map((x) => x.id), o.id] }))
                }}
              />
            ) : (
              <Button size="xs" variant="ghost" className="text-fg-tertiary" onClick={() => setAdding('maintainer')}>
                <Plus /> Add a maintainer
              </Button>
            )}
          </div>
        </SettingsCard>
      </SettingsSection>
    </div>
  )
}

/**
 * Secret config vars (Heroku-style): add one (kept encrypted for this app, never shown again), replace or delete
 * one, and allow the ones an employee set. Each change is saved at once; a running app starts again with it.
 */
function SecretVars({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [replacing, setReplacing] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (what: string, fn: () => Promise<AppDetail>) => {
    setBusy(true)
    try {
      onSaved(await fn())
      toast(what)
      return true
    } catch (e) {
      toast.error(errText(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const key = (replacing ?? name).trim()
  const add = async () => {
    const ok = await run(`${key} saved${a.status === 'running' ? ': the app starts again with it' : ''}`, () =>
      api.appConfig(a.id, { secret: { [key]: value } }),
    )
    if (ok) {
      setName('')
      setValue('')
      setReplacing(null)
    }
  }
  const vars = a.configSecrets ?? []
  return (
    <div className="flex flex-col gap-2" data-testid="app-config-vars">
      {vars.length > 0 && (
        <ul className="flex flex-col divide-y rounded-lg border">
          {vars.map((v) => (
            <li key={v.name} className="flex min-h-10 min-w-0 items-center gap-2.5 px-3 py-1.5">
              <KeyRound className={cn('size-3.5 shrink-0', v.status === 'pending' ? 'text-[#fc7840]' : 'text-fg-tertiary')} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-micro text-foreground">{v.name}</span>
                  {v.status === 'pending' && (
                    <span className="shrink-0 rounded-full bg-[#fc7840]/15 px-1.5 text-tiny font-medium text-[#fc7840]">
                      Waiting for you
                    </span>
                  )}
                </span>
                <span className="truncate text-micro text-fg-tertiary" title={formatDateTime(v.setAt)}>
                  set by {v.setBy.name ?? 'someone'} {agoPhrase(v.setAt)}
                  {v.from ? ' · from a key pasted in a message' : ''}
                </span>
              </span>
              <span className="hidden font-mono text-micro text-fg-quaternary sm:inline" aria-hidden>
                ••••••
              </span>
              {v.status === 'pending' && (
                <Button
                  type="button"
                  size="xs"
                  disabled={busy}
                  onClick={() => run(`${v.name} allowed`, () => api.allowAppConfig(a.id, v.name))}
                >
                  <Check /> Allow
                </Button>
              )}
              <RowActions
                label={`Actions for ${v.name}`}
                actions={[
                  {
                    label: 'Replace value',
                    icon: <Pencil />,
                    onSelect: () => {
                      setReplacing(v.name)
                      setValue('')
                    },
                  },
                  {
                    label: 'Delete',
                    icon: <Trash2 />,
                    destructive: true,
                    onSelect: () => run(`${v.name} deleted`, () => api.appConfig(a.id, { unset: [v.name] })),
                  },
                ]}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Input
          id="app-var-name"
          value={replacing ?? name}
          disabled={!!replacing}
          onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
          placeholder="NAME, e.g. OPENAI_API_KEY"
          aria-label="Secret var name"
          className="w-full font-mono text-micro sm:w-2/5"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
        />
        <Input
          id="app-var-value"
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={replacing ? `New value of ${replacing}` : 'Value'}
          aria-label={replacing ? `New value of ${replacing}` : 'Secret var value'}
          className="min-w-0 flex-1 font-mono text-micro"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (value && key) void add()
            }
          }}
        />
        <Button type="button" size="sm" variant="outline" disabled={busy || !value || !key} onClick={add}>
          {replacing ? 'Replace' : 'Add'}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setReplacing(null)}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  )
}

/** Deploy on push: from a branch, or only when asked. Saved on its own (it doesn't start the app again). */
function AutoDeploy({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [on, setOn] = useState(!!a.deployBranch)
  const [branch, setBranch] = useState(a.deployBranch ?? 'main')
  const [saving, setSaving] = useState(false)
  const changed = on !== !!a.deployBranch || (on && branch.trim() !== a.deployBranch)
  const save = async () => {
    setSaving(true)
    try {
      onSaved(await api.appSettings(a.id, { deployBranch: on ? branch.trim() : null }))
      toast(on ? `Deploys every new commit of ${branch.trim()}` : 'Deploys only when asked')
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <SettingsSection
      title="Deploys"
      actions={
        changed && (
          <Button type="button" size="sm" disabled={saving || (on && !branch.trim())} onClick={save}>
            Save
          </Button>
        )
      }
      testId="app-auto-deploy"
    >
      <SettingsCard>
        <SettingsRow
          label="Auto-deploy from a branch"
          hint="Each new commit of the branch is deployed: a merge on the project’s page, or a push the git host reports"
          htmlFor="app-auto-deploy"
        >
          <Switch id="app-auto-deploy" checked={on} onCheckedChange={setOn} />
        </SettingsRow>
        {on && (
          <SettingsRow
            label="Branch"
            hint={a.deployQueued ? `${a.deployQueued.commit.slice(0, 7)} is waiting to deploy` : undefined}
            htmlFor="app-deploy-branch"
          >
            <Input
              id="app-deploy-branch"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              className="w-48 font-mono text-micro"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </SettingsRow>
        )}
      </SettingsCard>
    </SettingsSection>
  )
}
