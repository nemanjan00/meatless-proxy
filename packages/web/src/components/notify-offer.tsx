import { Bell, Share, SquarePlus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.tsx'
import { useApi } from '@/lib/api.tsx'
import { currentPushSubscription, enablePush, type PushSupport, pushSupport } from '@/lib/pwa.ts'

/** Where "Not now" is remembered, per device. */
const DISMISSED_KEY = 'mp.notifyOffer.dismissedAt'
/** How long "Not now" hides the offer. */
export const OFFER_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000

/** What to offer: push on this device, the steps to install on iPhone (push needs it there), or nothing. */
export type NotifyOffer = 'push' | 'ios-install' | null

export function offerOf(o: {
  support: PushSupport
  /** Whether this device already has push on; undefined while it's looked up. */
  subscribed: boolean | undefined
  dismissedAt: number | null
  now: number
}): NotifyOffer {
  if (o.dismissedAt !== null && o.now - o.dismissedAt < OFFER_SNOOZE_MS) return null
  if (o.support === 'ios-install') return 'ios-install'
  if (o.support === 'supported' && o.subscribed === false) return 'push'
  return null
}

const readDismissed = (): number | null => {
  try {
    const v = Number(localStorage.getItem(DISMISSED_KEY))
    return Number.isFinite(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

const writeDismissed = (at: number) => {
  try {
    localStorage.setItem(DISMISSED_KEY, String(at))
  } catch {}
}

/**
 * A small card on the pages people land on (Now, Inbox) that offers notifications: turn push on for this device,
 * or on iPhone and iPad (where Safari pushes only to an app on the home screen) the steps to add it there. Nothing
 * once push is on, where the browser blocks or can't do it, or for two weeks after "Not now".
 */
export function NotifyOfferCard() {
  const api = useApi()
  const [support, setSupport] = useState<PushSupport>(() => pushSupport())
  const [subscribed, setSubscribed] = useState<boolean | undefined>(undefined)
  const [dismissedAt, setDismissedAt] = useState<number | null>(() => readDismissed())
  const [steps, setSteps] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (support !== 'supported') return
    let live = true
    currentPushSubscription()
      .then((sub) => live && setSubscribed(!!sub))
      .catch(() => live && setSubscribed(false))
    return () => {
      live = false
    }
  }, [support])

  const offer = offerOf({ support, subscribed, dismissedAt, now: Date.now() })
  if (!offer) return null
  // An iPad says it's a Mac (with touch).
  const device = typeof navigator !== 'undefined' && /iPad|Macintosh/.test(navigator.userAgent) ? 'iPad' : 'iPhone'

  const dismiss = () => {
    const at = Date.now()
    writeDismissed(at)
    setDismissedAt(at)
  }
  const turnOn = async () => {
    setBusy(true)
    try {
      const p = await enablePush(api)
      if (p === 'granted') {
        setSubscribed(true)
        toast('Notifications are on', { description: 'Choose what reaches you in Settings → Notifications.' })
      } else setSupport(pushSupport())
    } catch (e) {
      toast("Couldn't turn notifications on", { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="mx-4 mt-3 flex items-start gap-3 rounded-md border bg-level-1 px-3 py-2.5 text-small md:mx-6"
      data-testid="notify-offer"
    >
      <Bell className="mt-0.5 size-4 shrink-0 text-fg-tertiary" />
      <div className="min-w-0 flex-1">
        {offer === 'push' ? (
          <>
            <p className="font-medium">Get a notification when someone needs you</p>
            <p className="text-fg-tertiary">Replies, mentions and approvals reach this device, also when vegan isn't open.</p>
          </>
        ) : (
          <>
            <p className="font-medium">Get notifications on your {device}</p>
            <p className="text-fg-tertiary">Safari sends them only to apps on the Home Screen. Add vegan there once.</p>
            {steps && (
              <ol className="mt-2 list-decimal space-y-1 pl-4 text-fg-secondary" data-testid="ios-steps">
                <li>
                  Tap <Share className="inline size-3.5 align-[-2px]" aria-label="Share" /> Share in Safari's toolbar.
                </li>
                <li>
                  Tap <SquarePlus className="inline size-3.5 align-[-2px]" aria-hidden="true" /> Add to Home Screen.
                </li>
                <li>Open vegan from the Home Screen and turn notifications on here.</li>
              </ol>
            )}
          </>
        )}
        <div className="mt-2 flex items-center gap-2">
          {offer === 'push' ? (
            <Button size="sm" onClick={turnOn} disabled={busy || subscribed === undefined}>
              Turn on
            </Button>
          ) : (
            !steps && (
              <Button size="sm" onClick={() => setSteps(true)}>
                Add to Home Screen
              </Button>
            )
          )}
          <Button size="sm" variant="ghost" onClick={dismiss}>
            Not now
          </Button>
        </div>
      </div>
      <button
        type="button"
        onClick={dismiss}
        className="text-fg-quaternary transition-quick hover:text-foreground"
        aria-label="Dismiss"
      >
        <X className="size-4" />
      </button>
    </div>
  )
}
