import { useEffect } from 'react'
import { useInRouterContext, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { APP_VERSION, createUpdateNotifier, createVersionWatcher, DEV_VERSION, fetchDeployedVersion } from '@/lib/app-version.ts'
import { activateUpdate, checkForWorkerUpdate, registerServiceWorker } from '@/lib/pwa.ts'

/** One toast at a time: a newer version replaces the one shown. */
export const UPDATE_TOAST_ID = 'app-update'

/** The "new version" toast: stays until dismissed or refreshed, with one Refresh action. */
export function showUpdateToast() {
  toast('A new version of vegan is available', {
    id: UPDATE_TOAST_ID,
    description: 'Refresh to get the latest version.',
    duration: Number.POSITIVE_INFINITY,
    // With a new service worker waiting, it takes over first (src/lib/pwa.ts); either way the page reloads.
    action: { label: 'Refresh', onClick: () => void activateUpdate() },
  })
}

const notifyNewVersion = createUpdateNotifier(() => {
  showUpdateToast()
  // The new deployment's service worker installs now, so Refresh can switch to it.
  void checkForWorkerUpdate()
})

/** The service worker (src/sw/sw.ts): registered once; its waiting updates and notification clicks reach the app. */
function ServiceWorker() {
  const navigate = useNavigate()
  useEffect(() => registerServiceWorker({ onUpdate: () => showUpdateToast(), onNavigate: (path) => navigate(path) }), [navigate])
  return null
}

/**
 * Registers the service worker, and watches for a new deployment: checks /version.json every few minutes and when the tab comes back,
 * and shows the toast once per new version. A chunk that fails to preload (`vite:preloadError`) is a
 * sign of one, so it checks at once; the page itself is recovered by PageErrorBoundary.
 */
export function AppUpdates({ version = APP_VERSION }: { version?: string }) {
  const inRouter = useInRouterContext()
  useEffect(() => {
    if (version === DEV_VERSION) return undefined
    const watcher = createVersionWatcher({
      current: version,
      fetchVersion: () => fetchDeployedVersion(),
      onNewVersion: notifyNewVersion,
    })
    const onPreloadError = () => void watcher.check(true)
    watcher.start()
    window.addEventListener('vite:preloadError', onPreloadError)
    return () => {
      watcher.stop()
      window.removeEventListener('vite:preloadError', onPreloadError)
    }
  }, [version])
  return inRouter ? <ServiceWorker /> : null
}
