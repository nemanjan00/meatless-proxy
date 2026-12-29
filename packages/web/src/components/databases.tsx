import {
  ApiRequestError,
  DATABASE_TYPES,
  type DatabaseFields,
  type DatabaseInfo,
  type DatabaseTest,
  type DatabaseTls,
  databaseUrl,
} from '@mp/api'
import { Database, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { LoadingRows } from '@/components/empty.tsx'
import { FormSelect } from '@/components/form-select.tsx'
import { Segmented } from '@/components/knowledge-ui.tsx'
import { SectionTitle } from '@/components/page.tsx'
import { Badge } from '@/components/ui/badge.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx'
import { Input } from '@/components/ui/input.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'

const ENGINE = { postgres: 'Postgres', redis: 'Redis', mongo: 'MongoDB', elastic: 'Elasticsearch' } as const

const errorText = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : String(e))

/** The databases an employee reads directly (admins only): adding one takes a URL with a read-only login, never shown again. */
export function Databases({ employeeId }: { employeeId: string }) {
  const { can } = useAuth()
  if (!can('admin')) return null
  return <DatabasesSection employeeId={employeeId} />
}

function DatabasesSection({ employeeId }: { employeeId: string }) {
  const api = useApi()
  const list = useLoad((a) => a.databases(employeeId), [employeeId])
  const [editing, setEditing] = useState<DatabaseInfo | 'new' | null>(null)
  const [deleting, setDeleting] = useState<DatabaseInfo | null>(null)
  const [checking, setChecking] = useState<string | null>(null)

  const check = async (d: DatabaseInfo) => {
    setChecking(d.id)
    try {
      const r = await api.checkDatabase(d.id)
      if (r.ok) toast(`${d.name} answers`, { description: r.warnings.join(' ') || undefined })
      else toast.error(`${d.name} can't be read`, { description: r.error })
    } catch (e) {
      toast.error(`Checking ${d.name} failed`, { description: errorText(e) })
    } finally {
      setChecking(null)
    }
  }
  const remove = async (d: DatabaseInfo) => {
    setDeleting(null)
    try {
      await api.deleteDatabase(d.id)
      toast(`${d.name} removed`)
      list.reload()
    } catch (e) {
      toast.error(`Removing ${d.name} failed`, { description: errorText(e) })
    }
  }

  return (
    <section aria-label="Databases" className="max-w-[760px]" data-testid="databases" data-assistant-target="employee-databases">
      <SectionTitle
        className="mb-2"
        actions={
          <Button size="xs" variant="ghost" onClick={() => setEditing('new')}>
            <Plus /> Add database
          </Button>
        }
      >
        Databases
      </SectionTitle>
      <p className="mb-4 text-fg-tertiary">
        Databases this employee reads directly: Postgres, TimescaleDB, Redis, MongoDB and Elasticsearch. Only read-only logins are
        accepted.
      </p>
      {!list.data && !list.error && <LoadingRows rows={2} />}
      {list.error && <p className="mb-3 text-micro text-[var(--red)]">{errorText(list.error)}</p>}
      {list.data && (
        <div className="rounded-xl border">
          {!list.data.length && <div className="px-3 py-4 text-fg-tertiary">No databases yet.</div>}
          {list.data.map((d) => (
            <div key={d.id} className="border-b px-3 py-1.5 last:border-0" data-testid={`database-${d.name}`}>
              <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-mono text-micro text-foreground">{d.name}</span>
                <Badge variant="outline">{ENGINE[d.engine]}</Badge>
                <span
                  className="min-w-0 flex-1 truncate font-mono text-micro text-fg-quaternary"
                  title={`${d.target} · ${d.version}`}
                >
                  {d.target}
                </span>
                {d.savedQueries > 0 && (
                  <span className="text-micro text-fg-tertiary">
                    {d.savedQueries} saved {d.savedQueries === 1 ? 'query' : 'queries'}
                  </span>
                )}
                <span className="flex items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Check ${d.name}`}
                    disabled={checking === d.id}
                    onClick={() => void check(d)}
                  >
                    <RefreshCw />
                  </Button>
                  <Button variant="ghost" size="icon-xs" aria-label={`Edit ${d.name}`} onClick={() => setEditing(d)}>
                    <Pencil />
                  </Button>
                  <Button variant="ghost" size="icon-xs" aria-label={`Remove ${d.name}`} onClick={() => setDeleting(d)}>
                    <Trash2 />
                  </Button>
                </span>
              </div>
              {d.description && <p className="pb-1 text-micro text-fg-tertiary">{d.description}</p>}
              {!d.readOnlyLogin && (
                <p className="pb-1 text-micro text-[var(--orange)]">This database doesn't say whether its login only reads.</p>
              )}
            </div>
          ))}
        </div>
      )}
      {editing && (
        <DatabaseDialog
          database={editing === 'new' ? null : editing}
          employeeId={employeeId}
          onClose={() => setEditing(null)}
          onSaved={(d, warnings) => {
            toast(editing === 'new' ? `${d.name} added` : `${d.name} saved`, { description: warnings.join(' ') || d.version })
            setEditing(null)
            list.reload()
          }}
        />
      )}
      <Dialog open={!!deleting} onOpenChange={(v) => !v && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {deleting?.name}?</DialogTitle>
            <DialogDescription>
              The employee can't read it any more, and its connection URL is deleted. Saved queries stay, and work again if you
              add a database under the same name.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void remove(deleting!)}>
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid items-start gap-1 sm:grid-cols-[130px_1fr] sm:gap-3">
      <label htmlFor={id} className="pt-1.5">
        <span className="block text-mini text-fg-secondary">{label}</span>
        {hint && <span className="block text-micro text-fg-quaternary">{hint}</span>}
      </label>
      <div className="min-w-0">{children}</div>
    </div>
  )
}

const TLS_LABEL: Record<DatabaseTls, string> = {
  off: 'Off',
  verify: 'On',
  insecure: 'On, any certificate (self-signed)',
}
const NO_FIELDS: DatabaseFields = {
  host: '',
  port: '',
  username: '',
  password: '',
  database: '',
  tls: 'off',
  authDatabase: '',
  apiKey: '',
}

/**
 * Add or edit a database: its type, then the connection as fields or as a URL, and a test of it. A stored login is
 * never shown, so on edit the connection starts empty, and left empty the current one stays.
 */
function DatabaseDialog({
  database,
  employeeId,
  onClose,
  onSaved,
}: {
  database: DatabaseInfo | null
  employeeId: string
  onClose(): void
  onSaved(d: DatabaseInfo, warnings: string[]): void
}) {
  const api = useApi()
  const [name, setName] = useState(database?.name ?? '')
  const [description, setDescription] = useState(database?.description ?? '')
  const [typeId, setTypeId] = useState(
    () => (DATABASE_TYPES.find((t) => t.engine === (database?.engine ?? 'postgres')) ?? DATABASE_TYPES[0]!).id,
  )
  const type = DATABASE_TYPES.find((t) => t.id === typeId)!
  const [mode, setMode] = useState<'fields' | 'url'>('fields')
  const [url, setUrl] = useState('')
  const [fields, setFields] = useState(NO_FIELDS)
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tested, setTested] = useState<DatabaseTest | null>(null)

  /** What was said about the connection is about the one before this change. */
  const changed = () => {
    setError(null)
    setTested(null)
  }
  const set = (patch: Partial<DatabaseFields>) => {
    setFields((f) => ({ ...f, ...patch }))
    changed()
  }
  const empty = mode === 'url' ? !url.trim() : Object.entries(fields).every(([k, v]) => k === 'tls' || !v.trim())
  /** The URL as entered, or undefined to keep the stored one. */
  const connection = () => (empty && database ? undefined : mode === 'url' ? url.trim() : databaseUrl(type, fields))

  const act = async (what: 'test' | 'save', fn: (url: string | undefined) => Promise<void>) => {
    setBusy(what)
    changed()
    try {
      await fn(connection())
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(null)
  }
  const test = () =>
    act('test', async (entered) => {
      setTested(await (entered ? api.testDatabase({ url: entered, engine: type.engine }) : api.checkDatabase(database!.id)))
    })
  const save = () =>
    act('save', async (entered) => {
      const about = description.trim()
      const r = database
        ? await api.updateDatabase(database.id, { description: about, ...(entered ? { url: entered } : {}) })
        : await api.createDatabase({
            employeeId,
            name,
            url: entered!,
            engine: type.engine,
            ...(about ? { description: about } : {}),
          })
      onSaved(r.database, r.warnings)
    })

  const input = (key: Exclude<keyof DatabaseFields, 'tls'>, props: React.ComponentProps<typeof Input> = {}) => (
    <Input
      id={`db-${key}`}
      autoComplete="off"
      value={fields[key]}
      onChange={(e) => set({ [key]: e.target.value })}
      className="font-mono text-micro"
      {...props}
    />
  )

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-auto sm:max-w-xl" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-title1">
            <Database className="size-4 text-fg-tertiary" />
            {database ? `Edit ${database.name}` : 'Add a database'}
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Field id="db-type" label="Type" hint={database ? "Can't change" : undefined}>
            <FormSelect
              id="db-type"
              value={typeId}
              disabled={!!database}
              onChange={(id) => {
                const next = DATABASE_TYPES.find((t) => t.id === id)!
                setTypeId(id)
                // A choice this type doesn't have goes back to one it has.
                set(next.tls.includes(fields.tls) ? {} : { tls: 'verify' })
              }}
              options={DATABASE_TYPES.map((t) => ({ value: t.id, label: t.label }))}
            />
          </Field>
          <Field id="db-name" label="Name" hint={database ? "Can't change" : 'What the employee calls it'}>
            <Input
              id="db-name"
              value={name}
              disabled={!!database}
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'))}
              placeholder="analytics"
              className="font-mono text-micro"
            />
          </Field>
          <Field id="db-description" label="What's in it" hint="The employee chooses by this">
            <Input
              id="db-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Orders, signups and invoices, copied from production every hour"
            />
          </Field>
          <Field id="db-mode" label="Connection" hint={database ? 'Leave empty to keep the current one' : 'A read-only login'}>
            <Segmented
              label="Connection"
              value={mode}
              onChange={(m) => {
                setMode(m)
                changed()
              }}
              options={[
                { value: 'fields', label: 'Fields' },
                { value: 'url', label: 'URL' },
              ]}
            />
          </Field>
          {mode === 'url' ? (
            <Field id="db-url" label="Connection URL" hint="Stored encrypted, never shown again">
              <Input
                id="db-url"
                type="password"
                autoComplete="off"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value)
                  changed()
                }}
                placeholder={database ? '••••••••' : type.example}
                className="font-mono text-micro"
              />
              <p className="mt-1 break-all font-mono text-micro text-fg-quaternary">{type.example}</p>
            </Field>
          ) : (
            <>
              <Field id="db-host" label="Host" hint="A name or IP address">
                <div className="flex gap-1.5">
                  {input('host', { placeholder: 'db.example.com' })}
                  {input('port', {
                    'aria-label': 'Port',
                    inputMode: 'numeric',
                    placeholder: String(type.port),
                    className: 'w-20 shrink-0 font-mono text-micro',
                  })}
                </div>
              </Field>
              {type.database && (
                <Field id="db-database" label={type.database.label}>
                  {input('database', { placeholder: type.database.default ?? 'shop' })}
                </Field>
              )}
              <Field id="db-username" label="Username">
                {input('username', { placeholder: 'reader' })}
              </Field>
              <Field id="db-password" label="Password" hint="Stored encrypted, never shown again">
                {input('password', { type: 'password', autoComplete: 'new-password' })}
              </Field>
              {type.extra === 'authDatabase' && (
                <Field id="db-authDatabase" label="Auth database" hint="If the user was made in another one">
                  {input('authDatabase', { placeholder: 'admin' })}
                </Field>
              )}
              {type.extra === 'apiKey' && (
                <Field id="db-apiKey" label="API key" hint="Instead of a username and password">
                  {input('apiKey', { type: 'password' })}
                </Field>
              )}
              <Field id="db-tls" label="TLS">
                <FormSelect
                  id="db-tls"
                  value={fields.tls}
                  onChange={(tls) => set({ tls })}
                  options={type.tls.map((t) => ({ value: t, label: TLS_LABEL[t] }))}
                />
              </Field>
            </>
          )}
          {(error || tested?.error) && (
            <div role="alert" className="rounded-md border border-[var(--red)]/40 bg-[var(--red)]/10 px-3 py-2 text-micro">
              {error ?? tested?.error}
            </div>
          )}
          {tested?.ok && (
            <div role="status" className="rounded-md border px-3 py-2 text-micro">
              <span className="text-foreground">Connected to {tested.version}.</span>{' '}
              <span className="text-fg-secondary">
                {tested.readOnlyLogin ? 'The login can only read.' : tested.warnings.join(' ')}
              </span>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="sm:mr-auto"
              disabled={!!busy || (!database && empty)}
              onClick={() => void test()}
            >
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </Button>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!busy || !name || (!database && empty)}>
              {busy === 'save' ? 'Connecting…' : database ? 'Save' : 'Add database'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
