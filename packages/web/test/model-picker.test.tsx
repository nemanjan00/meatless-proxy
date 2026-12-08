import type { ModelList } from '@mp/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/app.tsx'
import { ModelPicker, NOT_LISTED } from '../src/components/model-picker.tsx'
import { sameModel } from '../src/components/pricing-settings.tsx'
import { DataProvider } from '../src/lib/api.tsx'
import { formatContext, isListed, loadModels, modelDetail } from '../src/lib/models.ts'
import { createMockDataLayer, EMP } from '../src/mock/index.ts'

const LIST: ModelList = {
  defaultModel: 'model-large',
  models: [
    { id: 'model-large', contextLength: 200_000, inputModalities: ['text', 'image'] },
    { id: 'model-small', ownedBy: 'acme', contextLength: 131_072 },
  ],
}

function Harness({
  initial = '',
  optional = true,
  onChange,
}: {
  initial?: string
  optional?: boolean
  onChange?(v: string): void
}) {
  const [value, setValue] = useState(initial)
  return (
    <ModelPicker
      aria-label="Model"
      value={value}
      onChange={(v) => {
        setValue(v)
        onChange?.(v)
      }}
      {...(optional ? { defaultLabel: 'Deployment default' } : {})}
    />
  )
}

function renderPicker(props: Parameters<typeof Harness>[0] = {}, list: ModelList | Error = LIST) {
  const data = createMockDataLayer({ now: Date.now() })
  data.api.models = list instanceof Error ? () => Promise.reject(list) : async () => structuredClone(list)
  render(
    <DataProvider value={data}>
      <Harness {...props} />
    </DataProvider>,
  )
  return data
}

describe('model helpers', () => {
  it('describes a model and tells whether a name is listed', () => {
    expect(formatContext(262_144)).toBe('256k')
    expect(formatContext(200_000)).toBe('200k')
    expect(formatContext(1_000_000)).toBe('1M')
    expect(modelDetail(LIST.models[0]!)).toBe('200k context · images')
    expect(modelDetail({ id: 'x' })).toBe('')
    expect(isListed('model-small', LIST)).toBe(true)
    expect(isListed(' other ', LIST)).toBe(false)
    expect(isListed('', LIST)).toBeUndefined()
    expect(isListed('other', undefined)).toBeUndefined()
    expect(isListed('other', { defaultModel: null, models: [] })).toBeUndefined()
    expect(sameModel('vendor/Model-1.5', 'model-1-5')).toBe(true)
  })

  it('shares one request per page and turns a failure into an empty list with the reason', async () => {
    const data = createMockDataLayer({ now: Date.now() })
    const spy = vi.fn(async () => LIST)
    data.api.models = spy
    await Promise.all([loadModels(data.api, 0), loadModels(data.api, 1000)])
    expect(spy).toHaveBeenCalledTimes(1)
    await loadModels(data.api, 120_000)
    expect(spy).toHaveBeenCalledTimes(2)
    data.api.models = () => Promise.reject(new Error('network down'))
    expect(await loadModels(data.api, 500_000)).toEqual({ defaultModel: null, models: [], reason: 'network down' })
  })
})

describe('ModelPicker', () => {
  it("lists the provider's models with search, marks the default, and picks one", async () => {
    const onChange = vi.fn()
    renderPicker({ onChange })
    const trigger = screen.getByRole('combobox', { name: 'Model' })
    await waitFor(() => expect(trigger).toHaveTextContent('Deployment defaultmodel-large'))
    await userEvent.click(trigger)
    const pop = await screen.findByTestId('model-picker')
    const large = within(pop).getByRole('option', { name: /^model-large/ })
    expect(large).toHaveTextContent('default')
    expect(large).toHaveTextContent('200k context · images')
    await userEvent.type(within(pop).getByPlaceholderText('Search or type a model name…'), 'small')
    expect(within(pop).queryByRole('option', { name: /^model-large/ })).not.toBeInTheDocument()
    await userEvent.click(within(pop).getByRole('option', { name: /^model-small/ }))
    expect(onChange).toHaveBeenLastCalledWith('model-small')
    expect(trigger).toHaveTextContent('model-small')
    expect(screen.queryByText(NOT_LISTED)).not.toBeInTheDocument()
  })

  it('takes a typed name the provider does not list, and says so', async () => {
    const onChange = vi.fn()
    renderPicker({ onChange })
    await userEvent.click(screen.getByRole('combobox', { name: 'Model' }))
    const pop = await screen.findByTestId('model-picker')
    await waitFor(() => expect(within(pop).getAllByRole('option').length).toBeGreaterThan(1))
    await userEvent.type(within(pop).getByPlaceholderText('Search or type a model name…'), 'model-secret{Enter}')
    // Enter picks the first match: the typed name, since no listed model matches it.
    expect(onChange).toHaveBeenLastCalledWith('model-secret')
    expect(screen.getByText(NOT_LISTED)).toBeInTheDocument()
  })

  it('clears an optional field back to the deployment default', async () => {
    const onChange = vi.fn()
    renderPicker({ onChange, initial: 'model-small' })
    await userEvent.click(screen.getByRole('combobox', { name: 'Model' }))
    const pop = await screen.findByTestId('model-picker')
    await userEvent.click(within(pop).getByRole('option', { name: /Deployment default/ }))
    expect(onChange).toHaveBeenLastCalledWith('')
  })

  it('has no default option when the field is required', async () => {
    renderPicker({ optional: false })
    const trigger = screen.getByRole('combobox', { name: 'Model' })
    expect(trigger).toHaveTextContent('Pick a model')
    await userEvent.click(trigger)
    const pop = await screen.findByTestId('model-picker')
    await within(pop).findByRole('option', { name: /^model-large/ })
    expect(within(pop).queryByRole('option', { name: /Deployment default/ })).not.toBeInTheDocument()
  })

  it('still takes any name when the provider has no list, and shows why', async () => {
    const onChange = vi.fn()
    renderPicker(
      { onChange, initial: 'model-x' },
      { defaultModel: 'model-large', models: [], reason: 'the provider has no model list' },
    )
    await userEvent.click(screen.getByRole('combobox', { name: 'Model' }))
    const pop = await screen.findByTestId('model-picker')
    expect(await within(pop).findByText(/the provider has no model list/)).toBeInTheDocument()
    // Nothing to compare with: an unknown name isn't marked.
    expect(screen.queryByText(NOT_LISTED)).not.toBeInTheDocument()
    await userEvent.type(within(pop).getByPlaceholderText('Search or type a model name…'), 'model-y')
    await userEvent.click(within(pop).getByRole('option', { name: /Use model-y/ }))
    expect(onChange).toHaveBeenLastCalledWith('model-y')
  })

  it('survives a failing API: the list is empty with the reason', async () => {
    renderPicker({}, new Error('server unreachable'))
    await userEvent.click(screen.getByRole('combobox', { name: 'Model' }))
    const pop = await screen.findByTestId('model-picker')
    expect(await within(pop).findByText(/server unreachable/)).toBeInTheDocument()
  })
})

describe('model fields use the picker', () => {
  it("Settings → Employees picks an employee's model and saves it", async () => {
    const data = createMockDataLayer({ now: Date.now() })
    render(
      <MemoryRouter initialEntries={[`/settings/employees?employee=${EMP.infra}`]}>
        <App data={data} />
      </MemoryRouter>,
    )
    const field = await screen.findByRole('combobox', { name: 'Model' })
    expect(field).toHaveTextContent('k3')
    await userEvent.click(field)
    const pop = await screen.findByTestId('model-picker')
    await userEvent.click(await within(pop).findByRole('option', { name: /k3-256k/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await data.api.getRecord('employee', EMP.infra)).data).toMatchObject({ model: 'k3-256k' }))
  })
})
