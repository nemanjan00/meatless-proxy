import type { Access } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { App } from '../src/app.tsx'
import { CON, createMockApi, createMockDb, createMockLive, mockId } from '../src/mock/index.ts'
import { PRP } from '../src/mock/proposals.ts'

function renderAt(path: string, access: Access = 'admin') {
  const db = createMockDb({ now: Date.now() })
  const api = createMockApi(db, { me: { id: CON.ana, name: 'Ana Novak', access } })
  const data = { api, live: createMockLive(db.now), mock: true }
  render(
    <MemoryRouter initialEntries={[path]}>
      <App data={data} />
    </MemoryRouter>,
  )
  return data
}

const INCIDENT = mockId('skl', 900)

describe('Skills → Browse', () => {
  it('lists the public catalog, searches it fuzzily, previews a skill and installs it', async () => {
    const user = userEvent.setup()
    const data = renderAt('/skills?tab=browse')
    expect(await screen.findByTestId('catalog-explainer')).toHaveTextContent(/npx skills add/)
    const rows = await screen.findAllByTestId('catalog-row')
    expect(rows.length).toBe(5)
    const incident = rows.find((r) => within(r).queryByText('incident-review'))!
    expect(within(incident).getByText('installed')).toBeInTheDocument()
    expect(within(incident).getByText('update available')).toBeInTheDocument()
    await user.type(screen.getByLabelText('Search public skills'), 'release-notes')
    await waitFor(() => expect(screen.getAllByTestId('catalog-row')).toHaveLength(1))
    await user.click(screen.getByTestId('catalog-row'))
    const preview = await screen.findByTestId('skill-preview')
    expect(await within(preview).findByText('template.md')).toBeInTheDocument()
    expect(within(preview).getByText(/nothing in it runs/)).toBeInTheDocument()
    await user.click(within(preview).getByTestId('install-skill'))
    await waitFor(async () =>
      expect((await data.api.skills()).some((k) => k.skill.data.name === 'release-notes' && k.skill.data.source)).toBe(true),
    )
  })

  it('members preview but do not install; viewers only browse', async () => {
    const user = userEvent.setup()
    renderAt('/skills?tab=browse', 'member')
    await user.click((await screen.findAllByTestId('catalog-row'))[0]!)
    const preview = await screen.findByTestId('skill-preview')
    expect(await within(preview).findByText('An admin installs public skills.')).toBeInTheDocument()
    expect(within(preview).queryByTestId('install-skill')).toBeNull()
  })

  it('installs from a repository like npx skills add takes it', async () => {
    const user = userEvent.setup()
    renderAt('/skills?tab=browse')
    await user.click(await screen.findByRole('button', { name: /From a repository/ }))
    const dialog = await screen.findByTestId('skill-from-url')
    await user.type(within(dialog).getByLabelText('Repository or folder'), 'example-org/agent-skills/lunch-order')
    await user.click(within(dialog).getByRole('button', { name: 'Look' }))
    expect(await screen.findByTestId('skill-preview')).toHaveTextContent('lunch-order')
  })
})

describe('an installed public skill', () => {
  it('shows its source and an update, reviews the diff, and updates it as a new version', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/skills/${INCIDENT}`)
    const panel = await screen.findByTestId('skill-source')
    expect(within(panel).getByText(/anthropics\/skills\/skills\/incident-review/)).toBeInTheDocument()
    expect(within(panel).getByTestId('skill-source-status')).toHaveTextContent('Update available')
    expect(screen.getByText(/Written outside the company/)).toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'Review update' }))
    const dialog = await screen.findByTestId('skill-update')
    expect(within(dialog).getAllByTestId('skill-change').length).toBeGreaterThan(0)
    await user.click(within(dialog).getByTestId('apply-update'))
    await waitFor(async () => expect((await data.api.skill(INCIDENT)).upstream?.updateAvailable).toBe(false))
  })

  it('asks for confirmation when it was modified locally', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/skills/${INCIDENT}`)
    await data.api.updateSkill(INCIDENT, { body: 'Our own way.' })
    await expect(data.api.updateSkillFromSource(INCIDENT)).rejects.toThrow(/confirm/)
    const panel = await screen.findByTestId('skill-source')
    await user.click(within(panel).getByRole('button', { name: 'Review update' }))
    const dialog = await screen.findByTestId('skill-update')
    expect(within(dialog).getByTestId('apply-update')).toBeDisabled()
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByTestId('apply-update'))
    await waitFor(async () => expect((await data.api.skill(INCIDENT)).skill.data.body).not.toBe('Our own way.'))
  })
})

describe('a skill.install proposal', () => {
  it('shows the skill and installs it on approval', async () => {
    const user = userEvent.setup()
    const data = renderAt(`/proposals/${PRP.lunchSkill}`)
    const section = await screen.findByTestId('proposal-skill')
    expect(within(section).getByText('lunch-order')).toBeInTheDocument()
    expect(within(section).getByText(/We order lunch together/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Approve and install' }))
    await waitFor(async () => expect((await data.api.skills()).some((k) => k.skill.data.name === 'lunch-order')).toBe(true))
  })
})
