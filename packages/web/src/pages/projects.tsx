import type { ApiClient, ApiRecord, ProjectData } from '@mp/api'
import { FolderKanban, Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { EmptyState, ErrorState, LoadingRows } from '@/components/empty.tsx'
import { NewProjectDialog } from '@/components/new-project-dialog.tsx'
import { Page } from '@/components/page.tsx'
import {
  Highlighted,
  RepoTreeControls,
  type RepoTreeItemContext,
  RepoTreeList,
  RepoTreeSearch,
  useRepoTree,
} from '@/components/repo-tree.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useLiveReload, useLoad } from '@/lib/api.tsx'
import { Can } from '@/lib/auth.tsx'
import { plainDoc } from '@/lib/doclinks.ts'
import { timeAgo } from '@/lib/format.ts'
import type { FuzzyField } from '@/lib/fuzzy.ts'
import { useNames } from '@/lib/names.ts'
import { projectLocation, projectRepoPath } from '@/lib/repo-tree.ts'

/** Where each viewer's open and closed project groups are kept. */
export const EXPANDED_KEY = 'mp.projects.expanded'
/** The server's largest page of records. */
const PAGE = 500

type Project = ApiRecord<ProjectData>

/** Every project, a page at a time (the server caps a page at 500). */
async function loadAllProjects(api: ApiClient): Promise<Project[]> {
  const out: Project[] = []
  for (;;) {
    const page = await api.listRecords<ProjectData>('project', { orderBy: 'name', dir: 'asc', limit: PAGE, offset: out.length })
    out.push(...page.items)
    if (!page.items.length || out.length >= page.total) return out
  }
}

const keyOf = (p: Project) => p.id
const locate = (p: Project) => projectLocation(p.data)
/** What search matches: the name first, then aliases, the full repository path and the description. */
const fields = (p: Project): FuzzyField[] => [
  { name: 'name', text: String(p.data.name ?? '') },
  { name: 'aliases', text: (p.data.aliases ?? []).join(' '), weight: 0.9 },
  { name: 'repo', text: projectRepoPath(p.data), weight: 0.8 },
  { name: 'description', text: plainDoc(String(p.data.description ?? '')), weight: 0.5 },
]

/** The Projects list: a tree by repository host and group, with fuzzy search over names, aliases, paths and descriptions. */
export function ProjectListPage({ title = 'Projects', basePath = '/projects' }: { title?: string; basePath?: string }) {
  const navigate = useNavigate()
  const [newOpen, setNewOpen] = useState(false)
  const list = useLoad((api) => loadAllProjects(api), [])
  // Projects show their lead, or "no lead": employees ask the lead for decisions.
  const leads = useLoad((api) => api.projectLeads(), [])
  useLiveReload(['records:project'], list.reload)
  const projects = list.data ?? NONE
  const names = useNames(projects.map((p) => String(p.data.description ?? '')))
  const tree = useRepoTree({
    items: projects,
    keyOf,
    locate,
    fields,
    onOpen: (p) => navigate(`${basePath}/${p.id}`),
    storageKey: EXPANDED_KEY,
    slashToFocus: true,
  })

  const row = (p: Project, { match, group, rowProps, rowClass }: RepoTreeItemContext) => {
    // Highlights index the text as searched, so a matched description keeps its links unnamed.
    const description = match?.positions.description
      ? plainDoc(String(p.data.description ?? ''))
      : plainDoc(String(p.data.description ?? ''), (_k, id) => names.get(id))
    // The second text: the description, or the alias or repository path that matched when the name didn't.
    let second: ReactNode = <Highlighted text={description} positions={match?.positions.description} />
    if (match && (match.best === 'aliases' || match.best === 'repo')) {
      const text = match.best === 'aliases' ? (p.data.aliases ?? []).join(' ') : projectRepoPath(p.data)
      second = <Highlighted text={text} positions={match.positions[match.best]} />
    }
    const lead = leads.data?.leads[p.id]
    return (
      <Link to={`${basePath}/${p.id}`} {...rowProps} className={rowClass} data-testid="record-row">
        <span className="text-fg-tertiary [&_svg]:size-4">
          <FolderKanban />
        </span>
        <span className="shrink-0 truncate text-fg-secondary group-hover:text-foreground" data-testid="project-row-name">
          <Highlighted text={String(p.data.name ?? p.id)} positions={match?.positions.name} />
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-tertiary">{second}</span>
        {group && (
          <span
            className="hidden max-w-64 shrink truncate font-mono text-micro text-fg-quaternary md:inline"
            data-testid="project-row-group"
          >
            {group}
          </span>
        )}
        {leads.data && (
          <span className="hidden shrink-0 text-micro text-fg-tertiary sm:inline" data-testid="project-row-lead">
            {lead?.length ? `lead ${lead.map((l) => l.name).join(', ')}` : 'no lead'}
          </span>
        )}
        {typeof p.data.status === 'string' && p.data.status && (
          <span className="shrink-0 rounded-sm border px-1 text-tiny text-fg-tertiary">{p.data.status}</span>
        )}
        <span className="min-w-8 shrink-0 text-right whitespace-nowrap text-micro text-fg-quaternary">
          {timeAgo(p.updatedAt)}
        </span>
      </Link>
    )
  }

  return (
    <Page
      title={title}
      icon={<FolderKanban />}
      actions={
        <Can>
          <Button size="sm" variant="outline" onClick={() => setNewOpen(true)}>
            <Plus /> New project
          </Button>
        </Can>
      }
      filters={
        <>
          <RepoTreeSearch state={tree} label="Search projects" />
          <RepoTreeControls state={tree} />
          <span className="ml-auto text-micro text-fg-tertiary" data-testid="project-count">
            {tree.searching ? `${tree.rows.length} of ${projects.length}` : projects.length}
          </span>
        </>
      }
    >
      {list.error && !list.data ? (
        <ErrorState error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <LoadingRows />
      ) : !projects.length ? (
        <EmptyState
          text="No projects yet."
          action={
            <Can>
              <Button size="sm" onClick={() => setNewOpen(true)}>
                New project
              </Button>
            </Can>
          }
        />
      ) : (
        <RepoTreeList
          state={tree}
          label="Projects by repository"
          className="py-1"
          testId="project"
          renderItem={row}
          empty={<EmptyState text={`No projects match “${tree.query.trim()}”.`} />}
        />
      )}
      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} onCreated={(r) => navigate(`${basePath}/${r.project.id}`)} />
    </Page>
  )
}

const NONE: Project[] = []
