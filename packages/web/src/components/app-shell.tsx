import {
  Activity,
  BookOpen,
  BookText,
  Brain,
  CalendarClock,
  ChartBar,
  Check,
  ChevronsUpDown,
  Container,
  FileText,
  Boxes,
  LayoutGrid,
  FolderKanban,
  IdCard,
  Inbox,
  KeyRound,
  Layers,
  LogOut,
  MessagesSquare,
  Moon,
  Radio,
  Search,
  Settings,
  Sparkles,
  Stamp,
  Sun,
  Users,
  Workflow,
  Zap,
} from 'lucide-react'
import { type ReactNode, Suspense, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router'
import { AssistantPanel } from '@/components/assistant-panel.tsx'
import { CommandMenu } from '@/components/command-menu.tsx'
import { InstallAppMenuItem } from '@/components/install-app.tsx'
import { EmployeeAvatar, PersonAvatar } from '@/components/people.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.tsx'
import { Kbd } from '@/components/ui/kbd.tsx'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable.tsx'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet.tsx'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
} from '@/components/ui/sidebar.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useIsMobile } from '@/hooks/use-mobile.ts'
import { useApi, useData, useLiveStatus, useLoad } from '@/lib/api.tsx'
import { AssistantProvider, useAssistant } from '@/lib/assistant.tsx'
import { FeaturesProvider } from '@/lib/features.tsx'
import { useAuth } from '@/lib/auth.tsx'
import { useEmployees } from '@/lib/employees.tsx'
import { NotificationsProvider, useNotifications } from '@/lib/notifications.tsx'
import { disablePush } from '@/lib/pwa.ts'
import { NAV_SHORTCUTS } from '@/lib/shortcuts.ts'
import { PageErrorBoundary } from '@/components/page-error.tsx'
import { THEME_TOGGLE_ATTR, useTheme } from '@/lib/theme.tsx'
import { cn } from '@/lib/utils.ts'

interface NavItem {
  to: string
  label: string
  icon: ReactNode
  badge?: number
  /** A `data-testid` for the badge (default `badge-<label>`). */
  badgeId?: string
}

function shortcutFor(to: string) {
  return NAV_SHORTCUTS.find((s) => s.to === to)?.keys
}

function NavGroup({ label, items }: { label?: string; items: NavItem[] }) {
  const { pathname } = useLocation()
  return (
    <SidebarGroup className="py-1">
      {label && <SidebarGroupLabel className="h-7 text-micro text-fg-tertiary">{label}</SidebarGroupLabel>}
      <SidebarGroupContent>
        <SidebarMenu className="gap-px">
          {items.map((item) => {
            const active = pathname === item.to || pathname.startsWith(`${item.to}/`)
            const keys = shortcutFor(item.to)
            return (
              <SidebarMenuItem key={item.to}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <SidebarMenuButton
                      asChild
                      isActive={active}
                      className={cn(
                        'h-7 gap-2.5 px-2 text-sidebar-foreground [&>svg]:size-4 [&>svg]:text-fg-tertiary',
                        active && 'bg-sidebar-accent text-foreground [&>svg]:text-foreground',
                      )}
                    >
                      <NavLink to={item.to}>
                        {item.icon}
                        <span>{item.label}</span>
                      </NavLink>
                    </SidebarMenuButton>
                  </TooltipTrigger>
                  {keys && (
                    <TooltipContent side="right" className="flex items-center gap-1.5">
                      {item.label}
                      {keys.map((k) => (
                        <Kbd key={k}>{k}</Kbd>
                      ))}
                    </TooltipContent>
                  )}
                </Tooltip>
                {item.badge ? (
                  <SidebarMenuBadge
                    className="text-tiny text-fg-tertiary"
                    data-testid={item.badgeId ?? `badge-${item.label.toLowerCase()}`}
                  >
                    {item.badge > 99 ? '99+' : item.badge}
                  </SidebarMenuBadge>
                ) : null}
              </SidebarMenuItem>
            )
          })}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

function EmployeeSwitcher() {
  const { employees, current, setCurrentId } = useEmployees()
  const label = current?.data.name ?? 'All employees'
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton className="h-9 gap-2 px-2 data-[state=open]:bg-sidebar-accent" aria-label="Switch employee">
          <EmployeeAvatar name={current?.data.name ?? 'All'} className="size-5" />
          <span className="truncate font-medium text-foreground">{label}</span>
          <ChevronsUpDown className="ml-auto size-3.5 text-fg-tertiary" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel className="text-micro text-fg-tertiary">Employees</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => setCurrentId(null)}>
          <Layers className="size-4" />
          All employees
          {!current && <Check className="ml-auto size-4" />}
        </DropdownMenuItem>
        {employees.map((e, i) => (
          <DropdownMenuItem key={e.id} onSelect={() => setCurrentId(e.id)}>
            <EmployeeAvatar name={e.data.name} className="size-4" />
            {e.data.name}
            {current?.id === e.id ? <Check className="ml-auto size-4" /> : <DropdownMenuShortcut>⌥{i + 1}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {current && (
          <DropdownMenuItem asChild>
            <NavLink to={`/employees/${current.id}`}>
              <IdCard className="size-4" />
              {current.data.name}’s page
            </NavLink>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild>
          <NavLink to="/settings/employees">
            <Settings className="size-4" />
            Manage employees
          </NavLink>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function LiveIndicator() {
  const status = useLiveStatus()
  const { mock } = useData()
  const color = status === 'open' ? 'var(--green)' : status === 'connecting' ? 'var(--yellow)' : 'var(--red)'
  const text = status === 'open' ? 'Live' : status === 'connecting' ? 'Reconnecting' : 'Offline'
  return (
    <div className="flex items-center gap-2 px-2 text-micro text-fg-tertiary" title={mock ? 'Mock data' : undefined}>
      <span className="size-1.5 rounded-full" style={{ background: color }} />
      {text}
      {mock && <span className="rounded-sm border px-1 text-tiny">mock</span>}
    </div>
  )
}

function ThemeToggle() {
  const { resolved, toggle } = useTheme()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          {...{ [THEME_TOGGLE_ATTR]: '' }}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            toggle({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
          }}
          className="inline-flex size-7 items-center justify-center rounded-md text-fg-tertiary transition-quick hover:bg-sidebar-accent hover:text-foreground"
          aria-label="Toggle theme"
        >
          {resolved === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        {resolved === 'dark' ? 'Light theme' : 'Dark theme'} <Kbd>⇧</Kbd>
        <Kbd>T</Kbd>
      </TooltipContent>
    </Tooltip>
  )
}

/** The signed-in person, in the sidebar footer: their access, their API tokens, and signing out. */
function UserMenu() {
  const { me, signOut } = useAuth()
  const api = useApi()
  const navigate = useNavigate()
  if (!me) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton className="h-9 gap-2 px-2 data-[state=open]:bg-sidebar-accent" aria-label="Your account">
          <PersonAvatar name={me.name} contactId={me.contactId} className="size-5" />
          <span className="min-w-0 truncate text-foreground">{me.name}</span>
          <span className="ml-auto rounded-sm border px-1 text-tiny text-fg-tertiary">{me.access}</span>
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-56">
        <DropdownMenuLabel className="font-normal">
          <div className="truncate text-foreground">{me.name}</div>
          <div className="truncate text-micro text-fg-tertiary">{me.email ?? `Signed in as a ${me.access}`}</div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {me.access !== 'viewer' && (
          <DropdownMenuItem asChild>
            <NavLink to="/proposals?mine=1">
              <Stamp className="size-4" />
              My requests
            </NavLink>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild>
          <NavLink to="/settings/tokens">
            <KeyRound className="size-4" />
            API tokens
          </NavLink>
        </DropdownMenuItem>
        <InstallAppMenuItem />
        <DropdownMenuItem
          onSelect={async () => {
            // This browser stops getting their push notifications: the next person to sign in here mustn't see them.
            await disablePush(api).catch(() => {})
            await signOut()
            navigate('/login', { replace: true })
          }}
        >
          <LogOut className="size-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Proposals waiting for an admin's decision, reloaded when the inbox changes (a new proposal is an inbox item). */
function usePendingProposals(enabled: boolean, unread: number): number {
  const pending = useLoad(
    (a) => (enabled ? a.proposals({ state: 'pending' }) : Promise.resolve(null)),
    // The inbox count is the signal to look again.
    [enabled, unread],
  )
  return pending.data?.items.length ?? 0
}

export function AppSidebar({ onSearch }: { onSearch: () => void }) {
  const { unread } = useNotifications()
  const { can } = useAuth()
  const admin = can('admin')
  const { employees } = useEmployees()
  const proposals = usePendingProposals(admin, unread)
  return (
    <Sidebar collapsible="offcanvas">
      <SidebarHeader className="gap-1 p-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <EmployeeSwitcher />
          </SidebarMenuItem>
        </SidebarMenu>
        <button
          type="button"
          onClick={onSearch}
          className="flex h-7 items-center gap-2 rounded-md border bg-background/40 px-2 text-fg-tertiary transition-quick hover:text-fg-secondary"
        >
          <Search className="size-3.5" />
          <span>Search or jump to…</span>
          <span className="ml-auto flex gap-0.5">
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>
      </SidebarHeader>
      <SidebarContent className="gap-0">
        <NavGroup
          items={[
            { to: '/inbox', label: 'Inbox', icon: <Inbox />, badge: unread },
            { to: '/now', label: 'Now', icon: <Activity /> },
            { to: '/sessions', label: 'Sessions', icon: <Workflow /> },
            { to: '/environments', label: 'Environments', icon: <Container /> },
            { to: '/chat', label: 'Chat', icon: <MessagesSquare /> },
          ]}
        />
        <NavGroup
          label="Employees"
          items={[
            ...employees.map((e) => ({
              to: `/employees/${e.id}`,
              label: e.data.name,
              icon: <EmployeeAvatar name={e.data.name} className="size-4" />,
            })),
            ...(admin
              ? [{ to: '/proposals', label: 'Proposals', icon: <Stamp />, badge: proposals, badgeId: 'badge-proposals' }]
              : []),
          ]}
        />
        <NavGroup
          label="Automation"
          items={[
            { to: '/triggers', label: 'Triggers', icon: <Zap /> },
            { to: '/schedules', label: 'Schedules', icon: <CalendarClock /> },
            { to: '/events', label: 'Events', icon: <Radio /> },
          ]}
        />
        <NavGroup
          label="Knowledge"
          items={[
            { to: '/projects', label: 'Projects', icon: <FolderKanban /> },
            { to: '/procedures', label: 'Procedures', icon: <BookOpen /> },
            { to: '/contacts', label: 'People', icon: <Users /> },
            { to: '/memory', label: 'Memory', icon: <Brain /> },
            { to: '/skills', label: 'Skills', icon: <Sparkles /> },
            { to: '/files', label: 'Files', icon: <FileText /> },
            { to: '/artifacts', label: 'Artifacts', icon: <LayoutGrid /> },
            { to: '/apps', label: 'Apps', icon: <Boxes /> },
          ]}
        />
        <NavGroup
          label="Workspace"
          items={[
            { to: '/usage', label: 'Usage', icon: <ChartBar /> },
            { to: '/docs', label: 'Docs', icon: <BookText /> },
            { to: '/settings', label: 'Settings', icon: <Settings /> },
          ]}
        />
      </SidebarContent>
      <SidebarFooter className="gap-1 p-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <UserMenu />
          </SidebarMenuItem>
        </SidebarMenu>
        <div className="flex items-center justify-between">
          <LiveIndicator />
          <ThemeToggle />
        </div>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

/**
 * The page, and the assistant's sidebar on its right (docs/spec.md#the-dashboard-assistant): a resizable
 * panel on wide screens, a sheet on phones. The page stays mounted when the assistant opens or closes.
 */
/**
 * Sections whose page stays mounted while you move inside them: switching a chat channel or thread keeps the
 * channel list, unread counts and directory instead of loading the whole page again (it flickered, empty badges
 * and all). Elsewhere a new path is a fresh page.
 */
const STAYS_MOUNTED = ['/chat']

/** The error boundary's key: a new one (a fresh page) for a new path, except inside a section that stays mounted. */
export const pageKey = (pathname: string) => STAYS_MOUNTED.find((p) => pathname === p || pathname.startsWith(`${p}/`)) ?? pathname

function ShellBody() {
  const { pathname } = useLocation()
  const mobile = useIsMobile()
  const assistant = useAssistant()!
  const page = (
    <PageErrorBoundary key={pageKey(pathname)}>
      <Suspense fallback={<div className="h-11 border-b" aria-busy="true" />}>
        <Outlet />
      </Suspense>
    </PageErrorBoundary>
  )
  const close = () => assistant.setOpen(false)
  if (mobile)
    return (
      <>
        {page}
        <Sheet open={assistant.open} onOpenChange={assistant.setOpen}>
          <SheetContent side="right" showCloseButton={false} className="w-full gap-0 p-0 sm:max-w-md">
            <SheetTitle className="sr-only">Assistant</SheetTitle>
            <SheetDescription className="sr-only">Ask the assistant about the app</SheetDescription>
            <div className="h-svh min-h-0 overflow-hidden">
              <AssistantPanel onClose={close} />
            </div>
          </SheetContent>
        </Sheet>
      </>
    )
  return (
    <ResizablePanelGroup orientation="horizontal" className="h-svh overflow-hidden">
      <ResizablePanel id="page" minSize={360}>
        <div className="h-full min-w-0 overflow-hidden">{page}</div>
      </ResizablePanel>
      {assistant.open && (
        <>
          <ResizableHandle />
          <ResizablePanel id="assistant" defaultSize={380} minSize={300} maxSize={640}>
            {/* Its own height and scroll: the header and the composer stay put, only the thread scrolls. */}
            <div className="h-svh min-h-0 overflow-hidden">
              <AssistantPanel onClose={close} className="border-l-0" />
            </div>
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  )
}

/** The app shell: collapsible sidebar, the page, the command menu, global shortcuts and live notifications. */
export function AppShell() {
  const [open, setOpen] = useState(false)
  const { toggle } = useTheme()
  const { employees, setCurrentId } = useEmployees()
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => !o)
      }
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const emp = employees[Number(e.code.slice(5)) - 1]
        if (emp) setCurrentId(emp.id)
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [employees, setCurrentId])
  return (
    <NotificationsProvider>
      <FeaturesProvider>
        <AssistantProvider>
          <SidebarProvider>
            <AppSidebar onSearch={() => setOpen(true)} />
            <SidebarInset className="min-w-0">
              <ShellBody />
            </SidebarInset>
            <CommandMenu open={open} onOpenChange={setOpen} onToggleTheme={toggle} />
          </SidebarProvider>
        </AssistantProvider>
      </FeaturesProvider>
    </NotificationsProvider>
  )
}
