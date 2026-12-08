import type { Access } from '@mp/api'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, type NavigateFunction, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { fileIconName } from '../src/components/file-icon.tsx'
import { readmeUrl } from '../src/components/project-readme.tsx'
import {
  ancestors,
  breadcrumbs,
  compareCells,
  filesHref,
  firstPart,
  languageOf,
  parseDelimited,
  parseFilesSplat,
  previewKind,
  resolvePath,
  sortRows,
} from '../src/lib/files.ts'
import { highlight } from '../src/lib/highlight.ts'
import { mockFileShares } from '../src/mock/files.ts'
import { CON, createMockApi, createMockDb, createMockLive, EMP, PRO } from '../src/mock/index.ts'
import { mockReadmes } from '../src/mock/projects.ts'

type Db = ReturnType<typeof createMockDb>
const ADMIN = { id: CON.ana, name: 'Ana Novak', access: 'admin' as const }

let where = ''
let go: NavigateFunction = () => {}
function Probe() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  go = useNavigate()
  return null
}

function renderAt(path: string, seed?: (db: Db) => void, who: { id: string; name: string; access: Access } = ADMIN) {
  const db = createMockDb({ now: Date.now() })
  seed?.(db)
  const api = createMockApi(db, { me: who })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={{ api, live: createMockLive(db.now), mock: true }} />
      <Probe />
    </MemoryRouter>,
  )
  return { api, db }
}

const put = (db: Db, path: string, content: string) =>
  db.files.get(EMP.billing)!.set(path, { path, content, version: 1, updatedAt: new Date().toISOString() })
const tree = () => screen.findByTestId('file-list')
const item = async (name: string | RegExp) => within(await tree()).findByRole('treeitem', { name })
const B = EMP.billing

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('file links', () => {
  it('builds and reads /files/<employee>/<path>, folders with a trailing slash', () => {
    expect(filesHref('emp_1', '/', true)).toBe('/files/emp_1/')
    expect(filesHref('emp_1', '/exports', true)).toBe('/files/emp_1/exports/')
    expect(filesHref('emp_1', '/exports/q3 report#2.csv')).toBe('/files/emp_1/exports/q3%20report%232.csv')
    expect(parseFilesSplat('exports/q3%20report%232.csv')).toEqual({ path: '/exports/q3 report#2.csv', dir: false })
    expect(parseFilesSplat('exports/')).toEqual({ path: '/exports', dir: true })
    expect(parseFilesSplat('')).toEqual({ path: '/', dir: true })
    expect(parseFilesSplat(undefined)).toEqual({ path: '/', dir: true })
    expect(ancestors('/a/b/c.txt')).toEqual(['/', '/a', '/a/b'])
    expect(breadcrumbs('/a/b')).toEqual([
      { name: 'a', path: '/a' },
      { name: 'b', path: '/a/b' },
    ])
    expect(resolvePath('/notes', '../scripts/./a.py')).toBe('/scripts/a.py')
    expect(resolvePath('/notes', '/x.md')).toBe('/x.md')
  })

  it('turns an old ?employee=&path= link into the clean URL', async () => {
    renderAt(`/files?employee=${B}&path=/notes/pay-123.md`)
    await screen.findByTestId('file-viewer')
    expect(where).toBe(`/files/${B}/notes/pay-123.md`)
  })

  it('opens a linked file directly: its preview, the folders on the way open, its row selected', async () => {
    renderAt(`/files/${B}/scripts/retry-key.ts`)
    const viewer = await screen.findByTestId('file-viewer')
    expect(viewer).toHaveAttribute('data-kind', 'code')
    expect(within(viewer).getByRole('heading', { name: 'retry-key.ts' })).toBeInTheDocument()
    expect(await item('retry-key.ts')).toHaveAttribute('aria-selected', 'true')
    expect(await item('scripts')).toHaveAttribute('aria-expanded', 'true')
    const crumbs = screen.getByTestId('file-breadcrumbs')
    expect(within(crumbs).getByRole('link', { name: 'scripts' })).toHaveAttribute('href', `/files/${B}/scripts/`)
    expect(within(crumbs).getByText('retry-key.ts')).toHaveAttribute('aria-current', 'page')
  })

  it('updates the URL while navigating, and back and forward go through it', async () => {
    renderAt(`/files/${B}/`)
    fireEvent.click(await item('exports'))
    await waitFor(() => expect(where).toBe(`/files/${B}/exports/`))
    expect(await screen.findByTestId('directory-view')).toHaveTextContent('charges.json')
    fireEvent.click(await item('charges.json'))
    await waitFor(() => expect(where).toBe(`/files/${B}/exports/charges.json`))
    expect(await screen.findByTestId('file-viewer')).toHaveAttribute('data-kind', 'json')

    act(() => go(-1))
    await waitFor(() => expect(where).toBe(`/files/${B}/exports/`))
    expect(await screen.findByTestId('directory-view')).toBeInTheDocument()
    act(() => go(-1))
    await waitFor(() => expect(where).toBe(`/files/${B}/`))
    act(() => go(1))
    act(() => go(1))
    await waitFor(() => expect(where).toBe(`/files/${B}/exports/charges.json`))
    expect(await screen.findByTestId('file-viewer')).toHaveAttribute('data-kind', 'json')
  })

  it('opens a folder linked without its trailing slash as a folder', async () => {
    renderAt(`/files/${B}/exports`)
    expect(await screen.findByTestId('directory-view')).toBeInTheDocument()
    expect(where).toBe(`/files/${B}/exports/`)
  })

  it('copies an absolute link to the open file', async () => {
    renderAt(`/files/${B}/notes/pay-123.md`)
    await screen.findByTestId('file-viewer')
    fireEvent.click(screen.getByTestId('copy-link'))
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`${window.location.origin}/files/${B}/notes/pay-123.md`),
    )
  })

  it('switches employees by URL', async () => {
    renderAt(`/files/${B}/`)
    const infra = await within(await tree()).findByRole('link', { name: 'Infra Bot' })
    fireEvent.click(infra)
    await waitFor(() => expect(where).toBe(`/files/${EMP.infra}/`))
    expect(await item('runbooks')).toBeInTheDocument()
  })
})

describe('who may open a link', () => {
  it('tells a person a file isn’t shared with them, without showing it', async () => {
    renderAt(`/files/${B}/notes/pay-123.md`, undefined, { id: CON.eli, name: 'Eli Brown', access: 'member' })
    expect(await screen.findByTestId('no-access')).toHaveTextContent(/don’t have access to this file/)
    expect(screen.queryByTestId('file-viewer')).not.toBeInTheDocument()
    expect(screen.queryByText(/ch_example_1/)).not.toBeInTheDocument()
  })

  it('opens it for the person it was shared with, read-only, and lists only what is shared', async () => {
    renderAt(
      `/files/${B}/notes/pay-123.md`,
      (db) => mockFileShares(db).push({ employeeId: B, path: '/notes/pay-123.md', contactId: CON.eli, permission: 'read' }),
      { id: CON.eli, name: 'Eli Brown', access: 'member' },
    )
    const viewer = await screen.findByTestId('file-viewer')
    expect(viewer).toHaveTextContent('PAY-123 notes')
    expect(within(viewer).queryByRole('button', { name: /Edit/ })).not.toBeInTheDocument()
    expect(await item(/^pay-123\.md/)).toBeInTheDocument()
    expect(within(await tree()).queryByRole('treeitem', { name: /^exports/ })).not.toBeInTheDocument()
    expect(within(await tree()).queryByRole('treeitem', { name: /retry-keys/ })).not.toBeInTheDocument()
  })

  it('lets an admin edit a text file, saving a new version', async () => {
    const { db } = renderAt(`/files/${B}/scripts/reconcile.py`)
    const viewer = await screen.findByTestId('file-viewer')
    fireEvent.click(within(viewer).getByRole('button', { name: /Edit/ }))
    fireEvent.change(screen.getByLabelText('Edit file'), { target: { value: 'print("hi")\n' } })
    fireEvent.click(screen.getByRole('button', { name: /Save/ }))
    await waitFor(() => expect(db.files.get(B)!.get('/scripts/reconcile.py')!.content).toBe('print("hi")\n'))
    expect(await screen.findByTestId('file-meta')).toHaveTextContent('v2')
  })
})

describe('which preview a file gets', () => {
  it('decides by the bytes first, then by the name', () => {
    const t = (path: string, extra: object = {}) => previewKind({ path, content: '', ...extra })
    expect(t('/a.png', { encoding: 'base64', mime: 'image/png' })).toBe('image')
    expect(t('/a.png', { encoding: 'base64', mime: 'application/octet-stream' })).toBe('binary')
    expect(t('/a.pdf', { encoding: 'base64', mime: 'application/pdf' })).toBe('pdf')
    expect(t('/a.bin', { encoding: 'base64' })).toBe('binary')
    expect(t('/a.svg')).toBe('svg')
    expect(t('/README.md')).toBe('markdown')
    expect(t('/a.csv')).toBe('csv')
    expect(t('/a.tsv')).toBe('tsv')
    expect(t('/a.json')).toBe('json')
    expect(t('/a.ts')).toBe('code')
    expect(t('/notes.txt')).toBe('code')
  })

  it('names the highlighting language by extension, file name or shebang', () => {
    expect(languageOf('/a.ts')).toBe('ts')
    expect(languageOf('/a.mjs')).toBe('javascript')
    expect(languageOf('/a.py')).toBe('python')
    expect(languageOf('/Dockerfile')).toBe('docker')
    expect(languageOf('/.env.local')).toBe('dotenv')
    expect(languageOf('/run', '#!/usr/bin/env bash')).toBe('shellscript')
    expect(languageOf('/notes.txt')).toBe('text')
    expect(languageOf('/LICENSE')).toBe('text')
  })

  it('parses CSV with quotes and sorts numbers as numbers', () => {
    expect(parseDelimited('a,b\n"x, y","say ""hi"""\r\n1,\n', ',')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['1', ''],
    ])
    expect(parseDelimited('a\tb\n1\t2', '\t')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(compareCells('9', '10')).toBeLessThan(0)
    expect(compareCells('1,200.50', '980')).toBeGreaterThan(0)
    const rows = [
      ['b', '10'],
      ['a', ''],
      ['c', '9'],
    ]
    expect(sortRows(rows, 1, 'asc').map((r) => r[0])).toEqual(['c', 'b', 'a'])
    expect(sortRows(rows, 1, 'desc').map((r) => r[0])).toEqual(['b', 'c', 'a'])
  })

  it('cuts a big text at a line end', () => {
    const text = `${'x'.repeat(90)}\n${'y'.repeat(50)}`
    expect(firstPart(text, 100)).toEqual({ shown: `${'x'.repeat(90)}\n`, more: true })
    expect(firstPart('short', 100)).toEqual({ shown: 'short', more: false })
  })

  it('highlights with both themes’ colours', async () => {
    const lines = await highlight('const x = 1\n', 'ts')
    expect(lines?.[0]?.map((t) => t.content).join('')).toBe('const x = 1')
    expect(lines?.[0]?.some((t) => t.style?.['--shiki-light'] && t.style['--shiki-dark'])).toBe(true)
    expect(await highlight('plain', 'text')).toBeNull()
    expect(await highlight('x', 'no-such-language')).toBeNull()
  }, 30_000)

  it('renders markdown, with Source showing the text; its relative links open the files next to it', async () => {
    renderAt(`/files/${B}/notes/index.md`)
    const preview = await screen.findByTestId('markdown-preview')
    expect(within(preview).getByRole('heading', { name: 'Notes' })).toBeInTheDocument()
    expect(within(preview).getByRole('link', { name: 'Retry keys' })).toHaveAttribute('href', `/files/${B}/notes/retry-keys.md`)
    expect(within(preview).getByRole('link', { name: 'reconcile.py' })).toHaveAttribute(
      'href',
      `/files/${B}/scripts/reconcile.py`,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(screen.getByRole('region', { name: 'File content' })).toHaveTextContent('# Notes')
    expect(screen.queryByTestId('markdown-preview')).not.toBeInTheDocument()
  })

  it('shows a CSV as a table that sorts by a column', async () => {
    renderAt(`/files/${B}/exports/refunds-2026-09.csv`)
    const table = await screen.findByTestId('csv-table')
    const firstCol = () =>
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getAllByRole('cell')[1]!.textContent)
    expect(firstCol()).toEqual(['INV-0977', 'INV-0981', 'INV-0990'])
    const amount = within(table).getByRole('button', { name: 'amount' })
    fireEvent.click(amount)
    expect(within(table).getByRole('columnheader', { name: /amount/ })).toHaveAttribute('aria-sort', 'ascending')
    expect(firstCol()).toEqual(['INV-0981', 'INV-0990', 'INV-0977'])
    fireEvent.click(amount)
    expect(firstCol()).toEqual(['INV-0977', 'INV-0990', 'INV-0981'])
    expect(screen.getByTestId('csv-count')).toHaveTextContent('3 rows · 3 columns')
  })

  it('shows JSON as a collapsible tree, and pretty-printed source', async () => {
    renderAt(`/files/${B}/exports/charges.json`)
    const t = await screen.findByTestId('json-tree')
    expect(t).toHaveTextContent('"currency": "USD"')
    const charges = within(t).getByRole('button', { name: /"charges"/ })
    expect(charges).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(charges)
    expect(charges).toHaveAttribute('aria-expanded', 'false')
    expect(charges).toHaveTextContent('3 items')
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(screen.getByRole('region', { name: 'File content' }).textContent).toContain('  "currency": "USD",')
  })

  it('shows a PDF inline and a binary file as a card to download', async () => {
    renderAt(`/files/${B}/exports/refunds-2026-09.pdf`)
    expect(await screen.findByTestId('pdf-preview')).toHaveAttribute('title', 'refunds-2026-09.pdf')
    act(() => go(`/files/${B}/exports/statements.zip`))
    const card = await screen.findByTestId('binary-file')
    expect(card).toHaveTextContent('Can’t preview this file')
    expect(within(card).getByRole('button', { name: /Download/ })).toBeInTheDocument()
  })

  it('shows the start of a big file, with Load more; wrap is a toggle', async () => {
    const big = Array.from({ length: 40_000 }, (_, i) => `line ${i} ${'.'.repeat(20)}`).join('\n')
    renderAt(`/files/${B}/logs/big.log`, (db) => put(db, '/logs/big.log', big))
    const more = await screen.findByTestId('load-more')
    expect(more).toHaveTextContent(/Showing the first 256 KB/)
    const code = screen.getByTestId('code-view')
    const before = code.querySelectorAll('[data-line-number]').length
    expect(before).toBeLessThan(40_000)
    fireEvent.click(within(more).getByRole('button', { name: 'Load all' }))
    await waitFor(() => expect(screen.getByTestId('code-view').querySelectorAll('[data-line-number]').length).toBe(40_000))
    expect(screen.queryByTestId('load-more')).not.toBeInTheDocument()
    const wrap = screen.getByTestId('wrap-toggle')
    const was = screen.getByTestId('code-view').dataset.wrap
    fireEvent.click(wrap)
    expect(screen.getByTestId('code-view').dataset.wrap).not.toBe(was)
  })
})

describe('icons by type', () => {
  it('maps names to the icon set: code by language, images, archives, documents, sheets', () => {
    expect(fileIconName('a.ts')).toBe('typescript')
    expect(fileIconName('a.py')).toBe('python')
    expect(fileIconName('a.png')).toBe('image')
    expect(fileIconName('a.tar.gz')).toBe('zip')
    expect(fileIconName('a.pdf')).toBe('pdf')
    expect(fileIconName('a.docx')).toBe('word')
    expect(fileIconName('a.csv')).toBe('table')
    expect(fileIconName('a.md')).toBe('markdown')
    expect(fileIconName('Dockerfile')).toBe('docker')
    expect(fileIconName('a.unknown-ext')).toBe('file')
  })

  it('shows them in the tree, with folders their own', async () => {
    renderAt(`/files/${B}/scripts/`)
    const ts = await item('retry-key.ts')
    expect(within(ts).getByTestId('file-type-icon')).toHaveAttribute('data-icon', 'typescript')
    expect((await item('scripts')).querySelector('[data-icon="folder-open"]')).not.toBeNull()
    expect((await item('drafts')).querySelector('[data-icon="folder"]')).not.toBeNull()
  })
})

describe('project README', () => {
  it('resolves relative links and images against the repository on its host', () => {
    const r = {
      path: 'docs/README.md',
      blobBase: 'https://git.example.com/a/b/-/blob/main',
      rawBase: 'https://git.example.com/a/b/-/raw/main',
    }
    expect(readmeUrl(r, 'guide.md#setup', 'link')).toBe('https://git.example.com/a/b/-/blob/main/docs/guide.md#setup')
    expect(readmeUrl(r, '../img/logo one.png', 'image')).toBe('https://git.example.com/a/b/-/raw/main/img/logo%20one.png')
    expect(readmeUrl(r, '/CONTRIBUTING.md', 'link')).toBe('https://git.example.com/a/b/-/blob/main/CONTRIBUTING.md')
    expect(readmeUrl(r, 'https://example.com/x', 'link')).toBe('https://example.com/x')
    expect(readmeUrl({ path: 'README.md' }, 'docs/a.md', 'link')).toBeNull()
  })

  it('renders the README on the project page, folded and collapsible, with a link to it', async () => {
    renderAt(`/projects/${PRO.payments}`)
    const section = await screen.findByTestId('project-readme')
    expect(within(section).getByRole('heading', { name: 'Payments API' })).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: 'runbook' })).toHaveAttribute(
      'href',
      'https://git.example.com/acme/payments-api/-/blob/main/docs/runbook.md',
    )
    expect(within(section).getByTestId('readme-link')).toHaveAttribute(
      'href',
      'https://git.example.com/acme/payments-api/-/blob/main/README.md',
    )
    const toggle = within(section).getByRole('button', { name: /README\.md/ })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(section).queryByTestId('readme-body')).not.toBeInTheDocument()
  })

  it('shows nothing when the repository has no README', async () => {
    renderAt(`/projects/${PRO.payments}`, (db) => mockReadmes(db).set(PRO.payments, null))
    await screen.findByTestId('project-repositories')
    await act(async () => {})
    expect(screen.queryByTestId('project-readme')).not.toBeInTheDocument()
  })
})
