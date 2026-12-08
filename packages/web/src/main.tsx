import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from '@/app.tsx'
import type { DataLayer } from '@/lib/api.tsx'
import { createServerDataLayer } from '@/lib/data-layer.ts'

async function dataLayer(): Promise<DataLayer> {
  if (import.meta.env.VITE_MOCK === '1') {
    const { createMockDataLayer } = await import('@/mock/index.ts')
    // `?as=member` or `?as=viewer` reviews the UI with less access than an admin's.
    const q = new URLSearchParams(window.location.search)
    const as = q.get('as')
    const access = as === 'member' || as === 'viewer' ? as : undefined
    const data = createMockDataLayer({ simulate: true, latencyMs: 60, traffic: true, ...(access ? { access } : {}) })
    // `?demo=first-run`: a half-set-up deployment (no limits, nobody has written yet), for the first-run checklist.
    if (q.get('demo') === 'first-run') for (const kind of ['limit', 'message']) data.api.db.records.get(kind)?.clear()
    return data
  }
  return createServerDataLayer()
}

dataLayer().then((data) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <BrowserRouter>
        <App data={data} />
      </BrowserRouter>
    </StrictMode>,
  )
})
