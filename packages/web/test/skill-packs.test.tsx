import type { Access } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { reviseList } from '../src/components/skill-packs.tsx'
import { CON, createMockApi, createMockDb, createMockLive } from '../src/mock/index.ts'

function renderAt(path: string, access: Access = 'admin') {
  const db = createMockDb({ now: Date.now() })
  const api = createMockApi(db, { me: { id: CON.ana, name: 'Ana Novak', access } })
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={{ api, live: createMockLive(db.now), mock: true }} />
    </MemoryRouter>,
  )
  return api
}
const zip = () => new File(['PK'], 'canteen.zip', { type: 'application/zip' })

describe('uploading a pack of skills', () => {
  it('shows what to revise, installs the ones picked, and removes the pack', async () => {
    const user = userEvent.setup()
    const api = renderAt('/skills')
    await user.click(await screen.findByRole('button', { name: /Upload a pack/ }))
    const dialog = await screen.findByTestId('skill-pack-dialog')
    await user.upload(within(dialog).getByLabelText('Pack zip'), zip())
    expect(await within(dialog).findAllByTestId('uploaded-skill')).toHaveLength(2)
    await user.click(within(dialog).getByRole('button', { name: /2 to revise/ }))
    expect(within(dialog).getByText('bash bin/save-menu.sh')).toBeInTheDocument()
    await user.click(within(dialog).getByLabelText('Install plan-the-menu'))
    await user.click(within(dialog).getByRole('radio', { name: 'By searching' }))
    await user.click(within(dialog).getByTestId('install-pack'))
    await waitFor(async () => expect((await api.skillPacks())[0]).toMatchObject({ name: 'canteen', skills: 1, unlisted: 1 }))

    const row = await screen.findByTestId('skill-pack')
    expect(row).toHaveTextContent('1 skill, found by searching')
    await user.click(within(row).getByRole('button', { name: /^canteen/ }))
    expect(within(row).getByText('take-orders')).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: 'More for canteen' }))
    await user.click(await screen.findByRole('menuitem', { name: /Remove the pack/ }))
    await user.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByTestId('skill-pack')).toBeNull())
  })

  it('is not offered to members', async () => {
    renderAt('/skills', 'member')
    await screen.findAllByTestId('skill-row')
    expect(screen.queryByRole('button', { name: /Upload a pack/ })).toBeNull()
  })

  it('writes the places to revise as a list, leaving out skills with none', () => {
    const base = { description: '', files: 1 }
    const text = reviseList({
      name: 'canteen',
      unused: ['hooks.json'],
      skills: [
        { ...base, dir: 'a', name: 'a', notes: [{ kind: 'script', what: 'bash x.sh', file: 'a/SKILL.md', line: 3 }] },
        { ...base, dir: 'b', name: 'b', notes: [] },
      ],
    })
    expect(text).toContain('`bash x.sh` (a/SKILL.md:3)')
    expect(text).toContain('- hooks.json')
    expect(text).not.toContain('## b')
  })
})
