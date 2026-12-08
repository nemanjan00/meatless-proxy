import type { AppDetail, AppLogs, AppSqlResult, AppStatusView } from '@mp/api'
import { Boxes, ExternalLink, Moon, Play, RotateCcw, Rocket, Trash2, X } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { AppRow, AppStatus, NoMaintainers } from '@/components/apps.tsx'
import { CopyButton } from '@/components/copy.tsx'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { Page, SectionTitle } from '@/components/page.tsx'
import { RecordPicker } from '@/components/record-picker.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { formatDateTime, pluralize, timeAgo } from '@/lib/format.ts'

const ALL = 'all'
const STATUSES: AppStatusView[] = ['running', 'sleeping', 'starting', 'deploying', 'failed', 'new']
const TABS = ['overview', 'releases', 'logs', 'data', 'settings', 'access'] as const
type Tab = (typeof TABS)[number]

const human = (n: number) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`)
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Apps: the server apps employees deployed that you may open, with filters by owner, maintainer, project and status. */
export function AppsPage() {
  const [q, setQ] = useState('')
  const [status, setStatus] = useState<string>(ALL)
  const [owner, setOwner] = useState<string>(ALL)
  const [maintainer, setMaintainer] = useState<string>(ALL)
  const [project, setProject] = useState<string>(ALL)
  const { data, error, loading, reload } = useLoad((api) => api.listApps(), [])
  const options = useMemo(() => {
    const owners = new Map<string, string>()
    const maintainers = new Map<string, string>()
    const projects = new Map<string, string>()
    for (const a of data ?? []) {
      if (a.ownerContactId) owners.set(a.ownerContactId, a.ownerName ?? a.ownerContactId)
      for (const m of a.maintainers) maintainers.set(m.id, m.name)
      if (a.projectId) projects.set(a.projectId, a.projectName ?? a.projectId)
    }
    const sorted = (m: Map<string, string>) => [...m].sort((x, y) => x[1].localeCompare(y[1]))
    return { owners: sorted(owners), maintainers: sorted(maintainers), projects: sorted(projects) }
  }, [data])
  const shown = (data ?? []).filter(
    (a) =>
      (status === ALL || a.status === status) &&
      (owner === ALL || a.ownerContactId === owner) &&
      (maintainer === ALL || a.maintainers.some((m) => m.id === maintainer)) &&
      (project === ALL || a.projectId === project) &&
      (!q.trim() || `${a.name} ${a.description ?? ''}`.toLowerCase().includes(q.trim().toLowerCase())),
  )
  const filter = (label: string, value: string, set: (v: string) => void, items: [string, string][]) =>
    items.length > 1 && (
      <Select value={value} onValueChange={set}>
        <SelectTrigger size="sm" className="h-7 w-40 text-mini" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All {label.toLowerCase()}s</SelectItem>
          {items.map(([id, name]) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  return (
    <Page
      title="Apps"
      icon={<Boxes />}
      filters={
        <>
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by name…"
            className="h-7 w-48 text-mini"
            aria-label="Filter apps"
          />
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger size="sm" className="h-7 w-32 text-mini" aria-label="Status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Any status</SelectItem>
              {STATUSES.map((s) => (
                <SelectItem key={s} value={s} className="capitalize">
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {filter('Owner', owner, setOwner, options.owners)}
          {filter('Maintainer', maintainer, setMaintainer, options.maintainers)}
          {filter('Project', project, setProject, options.projects)}
          <span className="ml-auto text-micro text-fg-quaternary">{data ? pluralize(shown.length, 'app') : ''}</span>
        </>
      }
    >
      {loading && !data ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : !shown.length ? (
        <EmptyState
          text={
            data?.length
              ? 'Nothing matches.'
              : 'No apps yet. Ask an employee for a small tool with a backend: it builds it in a project and deploys it here.'
          }
        />
      ) : (
        <ul className="flex flex-col divide-y" data-testid="app-list">
          {shown.map((a) => (
            <AppRow key={a.id} app={a} />
          ))}
        </ul>
      )}
    </Page>
  )
}

/** One app (`/apps/:name`): what it runs, its releases, logs, database, settings and who may open it. */
export function AppPage() {
  const { name = '' } = useParams()
  const api = useApi()
  const navigate = useNavigate()
  const [tab, setTab] = useState<Tab>('overview')
  const { data, error, loading, reload, setData } = useLoad((a) => a.app(name), [name])
  const [busy, setBusy] = useState(false)

  if (loading && !data)
    return (
      <Page title="App">
        <LoadingRows />
      </Page>
    )
  if (error || !data)
    return (
      <Page title="App">
        {(error as { status?: number } | undefined)?.status === 404 ? (
          <EmptyState text="This app doesn't exist, or it isn't shared with you." action={<Link to="/apps">All apps</Link>} />
        ) : (
          <ErrorState error={error ?? new Error('not found')} retry={reload} />
        )}
      </Page>
    )
  const a: AppDetail = data
  const act = async (what: string, fn: () => Promise<AppDetail | { app: AppDetail; ok: boolean }>) => {
    setBusy(true)
    try {
      const r = await fn()
      const next = 'app' in r ? r.app : r
      setData(next)
      if ('ok' in r && !r.ok) toast.error(`${what} failed: see the release's log`)
      else toast(`${what}: done`)
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!window.confirm(`Delete ${a.name}, its releases and its disk (/data)? Its address stops working.`)) return
    try {
      await api.deleteApp(a.id)
      toast('Deleted')
      navigate('/apps')
    } catch (e) {
      toast.error(errText(e))
    }
  }
  return (
    <Page
      title={a.name}
      icon={<Boxes />}
      actions={
        <>
          <AppStatus status={a.status} className="mr-1 hidden sm:inline-flex" />
          {a.url && (
            <Button size="sm" variant="secondary" asChild>
              <a href={a.url} target="_blank" rel="noreferrer">
                <ExternalLink /> Open
              </a>
            </Button>
          )}
          {a.canManage && a.status !== 'new' && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => act(a.status === 'running' ? 'Restart' : 'Start', () => api.restartApp(a.id))}
            >
              <Play /> {a.status === 'running' ? 'Restart' : 'Start'}
            </Button>
          )}
          {a.canManage && a.status === 'running' && !a.alwaysOn && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('Sleep', () => api.sleepApp(a.id))}>
              <Moon /> Sleep
            </Button>
          )}
        </>
      }
    >
      <div className="mx-auto w-full max-w-5xl px-4 py-4 sm:px-6">
        {!a.maintainers.length && (
          <p className="mb-3 rounded-lg border border-[#fc7840]/40 bg-[#fc7840]/10 px-3 py-2 text-mini text-fg-secondary">
            <NoMaintainers className="mr-1" /> Nobody can deploy {a.name} until {a.canManage ? 'you add' : 'its owner adds'} a
            maintainer (Access). It keeps running.
          </p>
        )}
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList variant="line" className="h-8 w-full justify-start gap-3 overflow-x-auto overflow-y-hidden border-b pb-0">
            {TABS.filter((t) => a.canManage || t === 'overview' || t === 'releases').map((t) => (
              <TabsTrigger key={t} value={t} className="flex-none px-0 capitalize">
                {t}
                {t === 'releases' && <span className="text-fg-quaternary tabular-nums">{a.releases.length}</span>}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="overview" className="pt-4">
            <Overview app={a} />
          </TabsContent>
          <TabsContent value="releases" className="pt-4">
            <Releases
              app={a}
              busy={busy}
              onRollback={(v) => act(`Rollback to v${v}`, () => api.rollbackApp(a.id, v))}
              onDeploy={() => act('Deploy', () => api.deployApp(a.id))}
            />
          </TabsContent>
          {a.canManage && (
            <>
              <TabsContent value="logs" className="pt-4">
                <Logs app={a} />
              </TabsContent>
              <TabsContent value="data" className="pt-4">
                <Data app={a} />
              </TabsContent>
              <TabsContent value="settings" className="pt-4">
                {'repo' in a.source && <AutoDeploy app={a} onSaved={setData} />}
                <ConfigVars app={a} onSaved={setData} />
                <Settings app={a} onSaved={setData} />
              </TabsContent>
              <TabsContent value="access" className="pt-4">
                <Access app={a} onSaved={setData} />
                <Button size="sm" variant="ghost" className="mt-6 text-destructive" onClick={remove}>
                  <Trash2 /> Delete app
                </Button>
              </TabsContent>
            </>
          )}
        </Tabs>
      </div>
    </Page>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-tertiary">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  )
}

function Overview({ app: a }: { app: AppDetail }) {
  const current = a.releases.find((r) => r.status === 'current')
  return (
    <div className="flex flex-col gap-4">
      {a.description && <p className="text-small text-fg-secondary">{a.description}</p>}
      {a.url ? (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md border bg-level-1 px-2 py-1.5 font-mono text-micro">{a.url}</code>
          <CopyButton value={a.url} label="Copy address" />
        </div>
      ) : (
        <p className="rounded-md border border-dashed px-3 py-2 text-micro text-fg-tertiary" data-testid="app-no-address">
          No address yet: this deployment has no apps domain. An admin sets APPS_DOMAIN (a wildcard DNS name such as
          *.apps.example.com); until then the app runs but can't be opened.
        </p>
      )}
      <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 text-mini sm:grid-cols-[140px_1fr]">
        <Field label="Status">
          <AppStatus status={a.status} />
          {a.statusReason && <span className="ml-2 text-micro text-fg-tertiary">{a.statusReason}</span>}
        </Field>
        <Field label="Serving">
          {current ? (
            <>
              v{current.version}
              {current.commit && <span className="ml-2 font-mono text-micro text-fg-tertiary">{current.commit.slice(0, 8)}</span>}
              {current.commitSubject && <span className="ml-2 text-fg-secondary">{current.commitSubject}</span>}
            </>
          ) : (
            <span className="text-fg-tertiary">nothing yet</span>
          )}
        </Field>
        <Field label="Owner">{a.ownerName ?? <span className="text-fg-tertiary">admins</span>}</Field>
        <Field label="Maintainers">
          {a.maintainers.length ? (
            a.maintainers.map((m, i) => (
              <span key={m.id}>
                {i > 0 && ', '}
                <Link to={`/employees/${m.id}`} className="text-[#828fff] hover:underline">
                  {m.name}
                </Link>
              </span>
            ))
          ) : (
            <NoMaintainers />
          )}
        </Field>
        {a.projectId && (
          <Field label="Project">
            <Link to={`/projects/${a.projectId}`} className="text-[#828fff] hover:underline">
              {a.projectName ?? a.projectId}
            </Link>
            {'repo' in a.source && a.source.ref && (
              <span className="ml-2 font-mono text-micro text-fg-tertiary">{a.source.ref}</span>
            )}
          </Field>
        )}
        {'files' in a.source && <Field label="Source">{a.source.files} (files)</Field>}
        {a.deployBranch && (
          <Field label="Deploys on push">
            <span className="font-mono text-micro">{a.deployBranch}</span>
            {a.deployQueued && (
              <span className="ml-2 text-micro text-fg-tertiary">{a.deployQueued.commit.slice(0, 8)} waiting to deploy</span>
            )}
          </Field>
        )}
        <Field label="Last request">{a.lastRequestAt ? timeAgo(a.lastRequestAt) : '—'}</Field>
        <Field label="Sleeps after">{a.alwaysOn ? 'never (always on)' : `${a.idleMinutes} idle minutes`}</Field>
        <Field label="Who opens it">{a.access.label}</Field>
        <Field label="Runs">
          <span className="font-mono text-micro">{a.image ?? a.dockerfile ?? 'node:22'}</span> · {a.start} · port {a.port}
        </Field>
      </dl>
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
  if (!a.releases.length) return <EmptyState text="No releases yet. Its employee deploys the first one with apps.deploy." />
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle
        actions={
          a.canManage && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={onDeploy}>
              <Rocket /> Deploy again
            </Button>
          )
        }
      >
        Every release is one commit (or a snapshot of files)
      </SectionTitle>
      <ul className="flex flex-col divide-y rounded-lg border" data-testid="app-releases">
        {a.releases.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-mini">
            <span className="w-8 shrink-0 font-medium tabular-nums">v{r.version}</span>
            <span
              className={
                r.status === 'current'
                  ? 'text-[#27a644]'
                  : r.status === 'failed'
                    ? 'text-[#eb5757]'
                    : r.status === 'building'
                      ? 'text-[#f0bf00]'
                      : 'text-fg-tertiary'
              }
            >
              {r.status}
            </span>
            {r.trigger && (
              <span
                className="rounded-sm border px-1 text-micro text-fg-tertiary"
                title={`Deployed on ${r.trigger.kind === 'merge' ? 'a merge into' : 'a push to'} ${r.trigger.branch}${r.trigger.actor ? ` by ${r.trigger.actor}` : ''}`}
              >
                auto
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-fg-secondary">
                {r.commit && <span className="mr-2 font-mono text-micro text-fg-tertiary">{r.commit.slice(0, 8)}</span>}
                {r.commitSubject ?? ('files' in r.source ? `files from ${r.source.files}` : '')}
              </span>
              {r.error && <span className="truncate text-micro text-[#eb5757]">{r.error}</span>}
              <span className="text-micro text-fg-quaternary">
                {r.commitAuthor ? `${r.commitAuthor.replace(/\s*<.*>$/, '')} · ` : ''}
                {r.createdBy.name ?? r.createdBy.id} · {formatDateTime(r.createdAt)}
                {r.size !== undefined ? ` · ${human(r.size)}` : ''}
              </span>
            </span>
            {a.canManage && r.status === 'previous' && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onRollback(r.version)} className="min-h-9">
                <RotateCcw /> Roll back
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Logs({ app: a }: { app: AppDetail }) {
  const [version, setVersion] = useState<string>('live')
  const { data, error, loading, reload } = useLoad(
    (api) => api.appLogs(a.id, version === 'live' ? { lines: 300 } : { version: Number(version) }),
    [a.id, version],
  )
  const logs: AppLogs | undefined = data
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle
        actions={
          <>
            <Select value={version} onValueChange={setVersion}>
              <SelectTrigger size="sm" className="h-7 w-36 text-mini" aria-label="Which log">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="live">Live</SelectItem>
                {a.releases.map((r) => (
                  <SelectItem key={r.version} value={String(r.version)}>
                    Release v{r.version}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" variant="ghost" onClick={reload}>
              Refresh
            </Button>
          </>
        }
      >
        {logs?.live ? 'What it prints now (secrets masked)' : 'What it printed when it started'}
      </SectionTitle>
      {loading && !data ? (
        <LoadingRows rows={3} />
      ) : error ? (
        <ErrorState error={error} retry={reload} />
      ) : (
        <pre className="max-h-[60svh] overflow-auto rounded-lg border bg-level-1 p-3 font-mono text-micro whitespace-pre-wrap text-fg-secondary">
          {logs?.text || 'Nothing yet.'}
        </pre>
      )}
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
    <section className="flex flex-col gap-2">
      <SectionTitle>Its SQLite database (/data/app.db), read-only</SectionTitle>
      <Textarea
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="min-h-20 font-mono text-small"
        aria-label="Query"
        spellCheck={false}
      />
      <Button size="sm" className="min-h-9 self-start" disabled={running} onClick={run}>
        Run
      </Button>
      {result && (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-micro">
            <thead>
              <tr className="border-b text-left text-fg-tertiary">
                {result.columns.map((c) => (
                  <th key={c} className="px-2 py-1 font-medium">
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
                    <td key={j} className="px-2 py-1 font-mono whitespace-nowrap">
                      {cell === null ? <span className="text-fg-quaternary">null</span> : String(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {result.truncated && <p className="px-2 py-1 text-micro text-fg-tertiary">Cut at the row or size limit.</p>}
        </div>
      )}
    </section>
  )
}

const envText = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
const parseEnv = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1)]),
  )

/**
 * Config vars (Heroku-style): add one (plain, or secret: stored encrypted for this app, never shown again), replace or
 * delete a secret one, and allow the ones an employee set. A running app starts again with a change.
 */
function ConfigVars({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [secret, setSecret] = useState(true)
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
  const add = async () => {
    const k = (replacing ?? name).trim()
    const ok = await run(`${k} saved${a.status === 'running' ? ': the app starts again with it' : ''}`, () =>
      api.appConfig(a.id, secret || replacing ? { secret: { [k]: value } } : { set: { [k]: value } }),
    )
    if (ok) {
      setName('')
      setValue('')
      setReplacing(null)
    }
  }
  return (
    <section className="mb-6 flex max-w-xl flex-col gap-2 text-mini" data-testid="app-config-vars">
      <SectionTitle>Config vars</SectionTitle>
      <p className="text-micro text-fg-tertiary">
        Keys and tokens this app needs: kept encrypted for this app only, set as variables when it starts, never shown again. One
        an employee sets waits for you to allow it.
      </p>
      {a.configSecrets.length > 0 && (
        <ul className="flex flex-col divide-y rounded-lg border">
          {a.configSecrets.map((v) => (
            <li key={v.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="font-mono text-small">{v.name}</span>
                <span className="ml-2 text-micro text-fg-tertiary">
                  {v.status === 'pending' ? 'waiting for you to allow it · ' : ''}set by {v.setBy.name ?? v.setBy.id},{' '}
                  {formatDateTime(v.setAt)}
                  {v.from ? ` · from a key sent in a message (${v.from})` : ''}
                </span>
              </span>
              {v.status === 'pending' && (
                <Button
                  size="sm"
                  className="min-h-9"
                  disabled={busy}
                  onClick={() => run(`${v.name} allowed`, () => api.allowAppConfig(a.id, v.name))}
                >
                  Allow
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="min-h-9"
                disabled={busy}
                onClick={() => {
                  setReplacing(v.name)
                  setValue('')
                }}
              >
                Replace
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="min-h-9 text-destructive"
                disabled={busy}
                onClick={() => run(`${v.name} deleted`, () => api.appConfig(a.id, { unset: [v.name] }))}
              >
                <Trash2 /> Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor="app-var-name" className="text-fg-tertiary">
            Name
          </label>
          <Input
            id="app-var-name"
            value={replacing ?? name}
            disabled={!!replacing}
            onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
            className="w-48 font-mono text-small"
            placeholder="OPENAI_API_KEY"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor="app-var-value" className="text-fg-tertiary">
            {replacing ? `New value of ${replacing}` : 'Value'}
          </label>
          <Input
            id="app-var-value"
            type={secret || replacing ? 'password' : 'text'}
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="min-w-40 font-mono text-small"
          />
        </div>
        {!replacing && (
          <div className="flex min-h-11 items-center gap-2">
            <Switch id="app-var-secret" checked={secret} onCheckedChange={setSecret} />
            <label htmlFor="app-var-secret">Secret</label>
          </div>
        )}
        <Button type="submit" size="sm" className="min-h-9" disabled={busy || !value || !(replacing ?? name).trim()}>
          {replacing ? 'Replace' : 'Add'}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" className="min-h-9" onClick={() => setReplacing(null)}>
            Cancel
          </Button>
        )}
      </form>
    </section>
  )
}

/** Deploy on push: on, from a branch, or off. Saved on its own (it doesn't restart the app). */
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
    <form
      className="mb-6 flex max-w-xl flex-col gap-2 text-mini"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex min-h-11 items-center gap-2">
        <Switch id="app-auto-deploy" checked={on} onCheckedChange={setOn} />
        <label htmlFor="app-auto-deploy">Auto-deploy from a branch</label>
      </div>
      {on && (
        <div className="flex flex-col gap-1">
          <label htmlFor="app-deploy-branch" className="text-fg-tertiary">
            Each new commit of this branch is deployed (a merge on the project's page, or a push the git host reports)
          </label>
          <Input
            id="app-deploy-branch"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            className="w-60 font-mono text-small"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
      )}
      {changed && (
        <Button type="submit" size="sm" className="min-h-9 self-start" disabled={saving || (on && !branch.trim())}>
          Save
        </Button>
      )}
    </form>
  )
}

function Settings({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [env, setEnv] = useState(envText(a.env))
  const [secrets, setSecrets] = useState(a.secrets.join(', '))
  const [idle, setIdle] = useState(String(a.idleMinutes))
  const [memory, setMemory] = useState(String(a.limits.memoryMb))
  const [alwaysOn, setAlwaysOn] = useState(a.alwaysOn)
  const [saving, setSaving] = useState(false)
  const save = async () => {
    setSaving(true)
    try {
      onSaved(
        await api.appSettings(a.id, {
          env: parseEnv(env),
          secrets: secrets
            .split(/[\s,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          idleMinutes: Number(idle),
          limits: { memoryMb: Number(memory) },
          ...(a.canAdmin ? { alwaysOn } : {}),
        }),
      )
      toast('Saved: a running app starts again with it')
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <form
      className="flex max-w-xl flex-col gap-3 text-mini"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor="app-env" className="text-fg-tertiary">
          Environment variables (NAME=value, one per line; not secrets)
        </label>
        <Textarea
          id="app-env"
          value={env}
          onChange={(e) => setEnv(e.target.value)}
          className="min-h-24 font-mono text-small"
          spellCheck={false}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="app-secrets" className="text-fg-tertiary">
          Secret names (values stay in Settings → Secrets, never here)
        </label>
        <Input
          id="app-secrets"
          value={secrets}
          onChange={(e) => setSecrets(e.target.value)}
          className="text-small"
          placeholder="STRIPE_KEY, SLACK_WEBHOOK_URL"
        />
      </div>
      <div className="flex flex-wrap gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="app-idle" className="text-fg-tertiary">
            Sleeps after (minutes idle)
          </label>
          <Input
            id="app-idle"
            type="number"
            inputMode="numeric"
            min={1}
            value={idle}
            onChange={(e) => setIdle(e.target.value)}
            className="w-32 text-small"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="app-memory" className="text-fg-tertiary">
            Memory (MiB)
          </label>
          <Input
            id="app-memory"
            type="number"
            inputMode="numeric"
            min={64}
            value={memory}
            onChange={(e) => setMemory(e.target.value)}
            className="w-32 text-small"
          />
        </div>
      </div>
      {a.canAdmin && (
        <div className="flex min-h-11 items-center gap-2">
          <Switch id="app-always-on" checked={alwaysOn} onCheckedChange={setAlwaysOn} />
          <label htmlFor="app-always-on">Always on: never sleeps, starts again after a restart of the host</label>
        </div>
      )}
      <Button type="submit" size="sm" className="min-h-9 self-start" disabled={saving}>
        Save
      </Button>
    </form>
  )
}

function Access({ app: a, onSaved }: { app: AppDetail; onSaved(next: AppDetail): void }) {
  const api = useApi()
  const [adding, setAdding] = useState(false)
  const save = async (fn: () => Promise<AppDetail>) => {
    try {
      onSaved(await fn())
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
  return (
    <div className="flex max-w-xl flex-col gap-5 text-mini">
      <section className="flex flex-col gap-2">
        <SectionTitle>Maintainers: the employees that deploy and operate it</SectionTitle>
        <ul className="flex flex-col gap-1">
          {a.maintainers.map((m) => (
            <li key={m.id} className="flex min-h-9 items-center gap-2">
              <span className="flex-1">{m.name}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove ${m.name}`}
                onClick={() =>
                  save(() => api.appPeople(a.id, { maintainers: a.maintainers.filter((x) => x.id !== m.id).map((x) => x.id) }))
                }
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
        {adding ? (
          <RecordPicker
            kinds={['employee']}
            exclude={a.maintainers.map((m) => m.id)}
            placeholder="Add an employee…"
            autoFocus
            onCancel={() => setAdding(false)}
            onPick={(o) => {
              setAdding(false)
              void save(() => api.appPeople(a.id, { maintainers: [...a.maintainers.map((x) => x.id), o.id] }))
            }}
          />
        ) : (
          <Button size="sm" variant="secondary" className="min-h-9 self-start" onClick={() => setAdding(true)}>
            Add a maintainer
          </Button>
        )}
      </section>
      <section className="flex flex-col gap-2">
        <SectionTitle>Who opens it</SectionTitle>
        <p className="text-fg-secondary">
          {a.ownerName ?? 'Admins'} and admins always. Now: {a.access.label}.
        </p>
        <div className="flex min-h-11 items-center gap-2">
          <Switch
            id="app-company"
            checked={a.sharing.company}
            onCheckedChange={(on) => save(() => api.shareApp(a.id, { ...sharing, company: on }))}
          />
          <label htmlFor="app-company">Everyone signed in</label>
        </div>
        {pub.enabled && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-fg-secondary">
              Public (anyone with the address): {pub.approvedAt ? 'on' : pub.requestedAt ? 'asked, waiting for an admin' : 'off'}
            </span>
            {!pub.approvedAt && !pub.requestedAt && (
              <Button size="sm" variant="ghost" onClick={() => save(() => api.appPublic(a.id, 'request'))}>
                Ask for it
              </Button>
            )}
            {a.canAdmin && !pub.approvedAt && pub.requestedAt && (
              <Button size="sm" variant="secondary" onClick={() => save(() => api.appPublic(a.id, 'approve'))}>
                Approve
              </Button>
            )}
            {(pub.approvedAt || pub.requestedAt) && (
              <Button size="sm" variant="ghost" onClick={() => save(() => api.appPublic(a.id, 'revoke'))}>
                Turn off
              </Button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
