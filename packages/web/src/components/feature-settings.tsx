import type { FeatureView } from '@mp/api'
import { toast } from 'sonner'
import { ErrorState, LoadingRows } from '@/components/empty.tsx'
import { SettingsCard } from '@/components/settings-ui.tsx'
import { Button } from '@/components/ui/button.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useApi, useLoad } from '@/lib/api.tsx'
import { useFeatures } from '@/lib/features.tsx'

/**
 * Settings → Features (admins): a switch per feature flag (docs/spec.md "Feature flags"). A change applies at
 * once, without a redeploy; "Reset" goes back to the deployment default (`FEATURES_OFF`).
 */
export function FeatureSettings() {
  const api = useApi()
  const shell = useFeatures()
  const list = useLoad((a) => a.features(), [])

  const set = async (f: FeatureView, enabled: boolean | null) => {
    try {
      const v = await api.setFeature(f.name, enabled)
      toast(`${f.label} ${v.enabled ? 'on' : 'off'}`, { description: v.enabled ? f.description : f.whenOff })
      list.reload()
      shell?.reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  if (list.error && !list.data) return <ErrorState error={list.error} retry={list.reload} />
  if (!list.data) return <LoadingRows />
  return (
    <div className="flex flex-col gap-4" data-testid="feature-settings">
      <p className="text-mini text-fg-tertiary">
        Newer features can be turned off here without a redeploy. A feature that is off is hidden or refuses, and says so.
      </p>
      <SettingsCard>
        {list.data.map((f) => (
          <div key={f.name} className="flex min-w-0 items-start gap-4 px-4 py-3" data-testid="feature-row">
            <div className="min-w-0 flex-1">
              <label htmlFor={`feature-${f.name}`} className="text-mini text-foreground">
                {f.label}
              </label>
              <p className="mt-0.5 text-micro text-fg-tertiary">{f.description}</p>
              <p className="mt-0.5 text-micro text-fg-quaternary">
                {f.enabled ? 'When off: ' : 'Off: '}
                {f.whenOff}
              </p>
            </div>
            <span className="flex shrink-0 items-center gap-2 pt-0.5">
              {f.override !== null && (
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-fg-tertiary"
                  title={`Back to this server’s default: ${f.default ? 'on' : 'off'} (FEATURES_OFF: ${f.name})`}
                  onClick={() => set(f, null)}
                >
                  Reset
                </Button>
              )}
              <Switch
                id={`feature-${f.name}`}
                checked={f.enabled}
                aria-label={`${f.label} on`}
                title={`Its name in FEATURES_OFF and the API: ${f.name}`}
                onCheckedChange={(v) => set(f, v)}
              />
            </span>
          </div>
        ))}
      </SettingsCard>
      <p className="text-micro text-fg-quaternary">
        Defaults come from the server’s configuration (<code className="font-mono">FEATURES_OFF</code>); a change here wins until
        you reset it.
      </p>
    </div>
  )
}
