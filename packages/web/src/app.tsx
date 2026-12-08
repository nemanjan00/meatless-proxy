import { type ComponentType, lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { AppShell } from '@/components/app-shell.tsx'
import { AppUpdates } from '@/components/app-updates.tsx'
import { PageErrorBoundary } from '@/components/page-error.tsx'
import { Toaster } from '@/components/ui/sonner.tsx'
import { TooltipProvider } from '@/components/ui/tooltip.tsx'
import { type DataLayer, DataProvider } from '@/lib/api.tsx'
import { AuthProvider, isGuest, RequireAuth, useAuth } from '@/lib/auth.tsx'
import { EmployeesProvider } from '@/lib/employees.tsx'
import { ThemeProvider } from '@/lib/theme.tsx'

/** Pages load on demand, one chunk per route (see vite.config.ts for the vendor chunks). */
const page = <M extends Record<K, ComponentType<any>>, K extends keyof M>(load: () => Promise<M>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })))

const AppPage = page(() => import('@/pages/apps.tsx'), 'AppPage')
const AppsPage = page(() => import('@/pages/apps.tsx'), 'AppsPage')
const ArtifactPage = page(() => import('@/pages/artifacts.tsx'), 'ArtifactPage')
const ArtifactsPage = page(() => import('@/pages/artifacts.tsx'), 'ArtifactsPage')
const ChatPage = page(() => import('@/pages/chat.tsx'), 'ChatPage')
const DocsPage = page(() => import('@/pages/docs.tsx'), 'DocsPage')
const EmployeePage = page(() => import('@/pages/employee.tsx'), 'EmployeePage')
const EnvironmentsPage = page(() => import('@/pages/environments.tsx'), 'EnvironmentsPage')
const EventsPage = page(() => import('@/pages/events.tsx'), 'EventsPage')
const GuestHomePage = page(() => import('@/pages/guest.tsx'), 'GuestHomePage')
const GuestSessionPage = page(() => import('@/pages/guest.tsx'), 'GuestSessionPage')
const FilesPage = page(() => import('@/pages/files.tsx'), 'FilesPage')
const InboxPage = page(() => import('@/pages/inbox.tsx'), 'InboxPage')
const LineagePage = page(() => import('@/pages/lineage.tsx'), 'LineagePage')
const LoginPage = page(() => import('@/pages/login.tsx'), 'LoginPage')
const MemoryPage = page(() => import('@/pages/memory.tsx'), 'MemoryPage')
const OAuthConsentPage = page(() => import('@/pages/oauth-consent.tsx'), 'OAuthConsentPage')
const PeoplePage = page(() => import('@/pages/people.tsx'), 'PeoplePage')
const PersonPage = page(() => import('@/pages/people.tsx'), 'PersonPage')
const SkillPage = page(() => import('@/pages/skills.tsx'), 'SkillPage')
const SkillsPage = page(() => import('@/pages/skills.tsx'), 'SkillsPage')
const NowPage = page(() => import('@/pages/now.tsx'), 'NowPage')
const ProcedurePage = page(() => import('@/pages/procedures.tsx'), 'ProcedurePage')
const ProposalPage = page(() => import('@/pages/proposals.tsx'), 'ProposalPage')
const ProposalsPage = page(() => import('@/pages/proposals.tsx'), 'ProposalsPage')
const ProceduresPage = page(() => import('@/pages/procedures.tsx'), 'ProceduresPage')
const RecordDetailPage = page(() => import('@/pages/records.tsx'), 'RecordDetailPage')
const RecordListPage = page(() => import('@/pages/records.tsx'), 'RecordListPage')
const ProjectListPage = page(() => import('@/pages/projects.tsx'), 'ProjectListPage')
const SchedulesPage = page(() => import('@/pages/schedules.tsx'), 'SchedulesPage')
const SessionDetailPage = page(() => import('@/pages/session-detail.tsx'), 'SessionDetailPage')
const SessionsPage = page(() => import('@/pages/sessions.tsx'), 'SessionsPage')
const SettingsPage = page(() => import('@/pages/settings.tsx'), 'SettingsPage')
const TriggersPage = page(() => import('@/pages/triggers.tsx'), 'TriggersPage')
const UsagePage = page(() => import('@/pages/usage.tsx'), 'UsagePage')

/** Knowledge pages: one generic list and detail per record kind. Procedures, people, skills and memory have their own pages. */
export const KNOWLEDGE = [{ path: 'projects', kind: 'project', title: 'Projects' }] as const

/**
 * `/p/<id>` (a share of a port) and `/previews/open` (a preview's bounce) are the server's (src/previews/share-routes.ts):
 * they check who opens them and send them to the app. The UI only lands here after signing in (`/login?next=…`), so it
 * hands the link back to the server with a full load, once (`opened=1` marks the second time, e.g. a dev server that
 * doesn't send these paths to the harness).
 */
function ShareLink() {
  const url = new URL(window.location.href)
  if (url.searchParams.get('opened') !== '1') {
    url.searchParams.set('opened', '1')
    window.location.replace(url.toString())
    return null
  }
  return (
    <p className="p-8 text-center text-fg-tertiary">
      This shared link is opened by the harness server. <a href="/now">Back to the harness</a>
    </p>
  )
}

/**
 * A guest (signed in with Slack, no access: docs/spec.md "Guests") gets only these: what was shared with them,
 * and their own DMs' sessions. The server refuses them everything else anyway.
 */
function GuestRoutes() {
  return (
    <PageErrorBoundary>
      <Suspense fallback={null}>
        <Routes>
          <Route path="login" element={<LoginPage />} />
          <Route index element={<GuestHomePage />} />
          <Route path="sessions/:id" element={<GuestSessionPage />} />
          {/* An app signing in with OAuth: the page tells a guest they can't connect apps. */}
          <Route path="oauth/consent" element={<OAuthConsentPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </PageErrorBoundary>
  )
}

export function AppRoutes() {
  const { me } = useAuth()
  if (isGuest(me)) return <GuestRoutes />
  return (
    <Routes>
      <Route path="p/:id" element={<ShareLink />} />
      {/* Where a preview bounces a viewer to sign in (src/previews/share-routes.ts): the server's, like /p/. */}
      <Route path="previews/open" element={<ShareLink />} />
      <Route
        path="login"
        element={
          <PageErrorBoundary>
            <Suspense fallback={null}>
              <LoginPage />
            </Suspense>
          </PageErrorBoundary>
        }
      />
      {/* An app signing in with OAuth (docs/spec.md "Signing in apps with OAuth"): its own page, after signing in. */}
      <Route
        path="oauth/consent"
        element={
          <RequireAuth>
            <PageErrorBoundary>
              <Suspense fallback={null}>
                <OAuthConsentPage />
              </Suspense>
            </PageErrorBoundary>
          </RequireAuth>
        }
      />
      <Route
        element={
          <RequireAuth>
            <EmployeesProvider>
              <AppShell />
            </EmployeesProvider>
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="/now" replace />} />
        <Route path="inbox" element={<InboxPage />} />
        <Route path="now" element={<NowPage />} />
        <Route path="sessions" element={<SessionsPage />} />
        <Route path="sessions/:id" element={<SessionDetailPage />} />
        <Route path="environments" element={<EnvironmentsPage />} />
        <Route path="lineage/:id" element={<LineagePage />} />
        <Route path="triggers" element={<TriggersPage />} />
        <Route path="schedules" element={<SchedulesPage />} />
        <Route path="events" element={<EventsPage />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="chat/:channelId" element={<ChatPage />} />
        <Route path="chat/:channelId/:threadId" element={<ChatPage />} />
        {KNOWLEDGE.map((k) => (
          <Route
            key={k.path}
            path={k.path}
            element={
              k.kind === 'project' ? (
                // Projects are a tree by repository group, with fuzzy search.
                <ProjectListPage title={k.title} basePath={`/${k.path}`} />
              ) : (
                <RecordListPage kind={k.kind} title={k.title} basePath={`/${k.path}`} />
              )
            }
          />
        ))}
        {KNOWLEDGE.map((k) => (
          <Route
            key={`${k.path}-d`}
            path={`${k.path}/:id`}
            element={<RecordDetailPage kind={k.kind} title={k.title} basePath={`/${k.path}`} />}
          />
        ))}
        <Route path="procedures" element={<ProceduresPage />} />
        <Route path="contacts" element={<PeoplePage />} />
        <Route path="contacts/:id" element={<PersonPage />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="skills/:id" element={<SkillPage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="memory/:id" element={<MemoryPage />} />
        <Route path="procedures/:id" element={<ProcedurePage />} />
        <Route path="records/:kind/:id" element={<RecordDetailPage />} />
        <Route path="employees/:id" element={<EmployeePage />} />
        <Route path="proposals" element={<ProposalsPage />} />
        <Route path="proposals/:id" element={<ProposalPage />} />
        <Route path="files" element={<FilesPage />} />
        <Route path="files/:employeeId/*" element={<FilesPage />} />
        <Route path="artifacts" element={<ArtifactsPage />} />
        <Route path="apps" element={<AppsPage />} />
        <Route path="apps/:name" element={<AppPage />} />
        {/* The link employees post: `<PUBLIC_URL>/a/<id>`. */}
        <Route path="a/:id" element={<ArtifactPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="docs" element={<DocsPage />} />
        <Route path="docs/:name" element={<DocsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="settings/:section" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/now" replace />} />
      </Route>
    </Routes>
  )
}

export function App({ data }: { data: DataLayer }) {
  return (
    <ThemeProvider>
      <DataProvider value={data}>
        <AuthProvider>
          <TooltipProvider delayDuration={400}>
            <AppRoutes />
            <Toaster position="bottom-right" />
            <AppUpdates />
          </TooltipProvider>
        </AuthProvider>
      </DataProvider>
    </ThemeProvider>
  )
}
