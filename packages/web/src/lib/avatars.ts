import type { ApiClient, PersonAvatars } from '@mp/api'
import { useEffect, useSyncExternalStore } from 'react'
import { useOptionalApi } from '@/lib/api.tsx'

/** How long the loaded pictures are used before they're loaded again (on the next avatar that asks). */
const TTL_MS = 5 * 60_000

let loaded: { api: ApiClient; at: number } | null = null
let current: PersonAvatars = {}
const listeners = new Set<() => void>()

const notify = () => {
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
const snapshot = () => current

/** Loads everyone's profile picture once (`GET /api/people/avatars`), again after a few minutes. */
function load(api: ApiClient) {
  if (loaded && loaded.api === api && Date.now() - loaded.at < TTL_MS) return
  const mine = { api, at: Date.now() }
  loaded = mine
  api.personAvatars().then(
    (m) => {
      if (loaded !== mine) return
      current = m
      notify()
    },
    // Not allowed or not reachable: initials, as before.
    () => undefined,
  )
}

/** Records a person's picture after it changed here (the person page), so every avatar shows it at once. */
export function noteAvatar(contactId: string, url: string | undefined) {
  if (current[contactId] === url) return
  const next = { ...current }
  if (url) next[contactId] = url
  else delete next[contactId]
  current = next
  notify()
}

/** A contact's profile picture URL (from Slack), when they have one; undefined while loading or without one. */
export function useAvatarUrl(contactId: string | undefined): string | undefined {
  const api = useOptionalApi()
  const map = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => {
    if (api && contactId) load(api)
  }, [api, contactId])
  return contactId ? map[contactId] : undefined
}
