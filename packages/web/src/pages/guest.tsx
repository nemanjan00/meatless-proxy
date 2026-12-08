import type { SharedSession } from '@mp/api'
import { ArrowLeft, LogOut } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { Timeline } from '@/components/history.tsx'
import { StatusIcon } from '@/components/status-icon.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useLoad } from '@/lib/api.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { timeAgo } from '@/lib/format.ts'
import type { StatusKey } from '@/lib/status.ts'

/**
 * The pages a guest gets (docs/spec.md "Guests"): someone who signed in with Slack without an access. They
 * see what was shared with them and their own DMs' work with employees, read only, and nothing else.
 */
function GuestLayout({ title, back, children }: { title: string; back?: boolean; children: ReactNode }) {
  const { me, signOut } = useAuth()
  return (
    <div className="flex min-h-svh flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
        {back && (
          <Button asChild size="icon-sm" variant="ghost" aria-label="Shared with you" className="text-fg-tertiary">
            <Link to="/">
              <ArrowLeft />
            </Link>
          </Button>
        )}
        <h1 className="min-w-0 truncate font-medium text-foreground">{title}</h1>
        <span className="ml-auto truncate text-micro text-fg-tertiary">{me?.name}</span>
        <span className="rounded-sm border px-1 text-tiny text-fg-tertiary">guest</span>
        <Button size="icon-sm" variant="ghost" aria-label="Sign out" className="text-fg-tertiary" onClick={() => signOut()}>
          <LogOut />
        </Button>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1">{children}</main>
    </div>
  )
}

function SessionRow({ s }: { s: SharedSession }) {
  return (
    <Link to={`/sessions/${s.id}`} className="flex h-9 items-center gap-3 px-6 hover:bg-secondary">
      <StatusIcon status={s.status as StatusKey} />
      <span className="min-w-0 flex-1 truncate text-fg-secondary">{s.title || 'Untitled'}</span>
      <span className="shrink-0 text-micro text-fg-tertiary">{s.employeeName}</span>
      <span className="w-16 shrink-0 text-right text-micro text-fg-quaternary">{timeAgo(s.updatedAt)}</span>
    </Link>
  )
}

/** A guest's home page: what was shared with them. */
export function GuestHomePage() {
  const shared = useLoad((api) => api.sharedWithMe(), [])
  return (
    <GuestLayout title="Shared with you">
      <p className="px-6 pt-4 pb-2 text-micro text-fg-tertiary">
        You're signed in as a guest: you see what was shared with you, and your direct messages with AI employees. Ask an admin
        for an access to see more.
      </p>
      {shared.error ? (
        <ErrorState error={shared.error} retry={shared.reload} />
      ) : !shared.data ? (
        <LoadingRows rows={4} />
      ) : shared.data.sessions.length === 0 ? (
        <EmptyState text="Nothing was shared with you yet. Links people send you open here." />
      ) : (
        <div className="flex flex-col py-2">
          {shared.data.sessions.map((s) => (
            <SessionRow key={s.id} s={s} />
          ))}
        </div>
      )}
    </GuestLayout>
  )
}

/** One of a guest's sessions, read only: its title and history. */
export function GuestSessionPage() {
  const { id = '' } = useParams()
  const detail = useLoad((api) => api.getSession(id), [id])
  const history = useLoad((api) => api.sessionHistory(id), [id])
  const title = detail.data?.session.data.title || 'Session'
  const error = detail.error ?? history.error
  return (
    <GuestLayout title={title} back>
      {error ? (
        <EmptyState text="This isn't shared with you, or it doesn't exist." />
      ) : !detail.data || !history.data ? (
        <LoadingRows />
      ) : (
        <div className="px-6 py-4">
          <div className="mb-4 flex items-center gap-2 text-micro text-fg-tertiary">
            <StatusIcon status={detail.data.session.data.status as StatusKey} />
            {detail.data.employee.name}
          </div>
          <Timeline entries={history.data} />
        </div>
      )}
    </GuestLayout>
  )
}
