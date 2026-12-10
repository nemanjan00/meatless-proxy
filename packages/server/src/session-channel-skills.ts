import { errorMessage } from '@mp/core'
import { runInput } from '@mp/router'
import {
  assignedProjectsOf,
  channelSkillsEntry,
  placeLabeler,
  placeOfEvent,
  placesOfSession,
  rememberPlaces,
  routerChannelSkillsEntry,
} from '@mp/stdlib'
import { skillPlaceNamer } from './knowledge/skill-channels.ts'
import type { Services } from './services.ts'

/**
 * Channel skills in runs (docs/spec.md "Channel skills"): when the router starts a run for a delivery,
 *
 * - in a router context, the names and descriptions of the skills of the event's channel (only that one) go into the
 *   run's input, so it routes with them in mind; its runs are ephemeral, so nothing stays;
 * - in any other session, the event's channel is noted in the session (so its tools see it), and the channel skills
 *   of every place it works in go into the input after its history: the offered ones listed, the `always` ones with
 *   their instructions. Not again while the session's last such entry says the same, so the history doesn't grow and
 *   the cached prefix stays.
 *
 * Sessions started by tools (a router handing work over) get the same entry from `kit.startRun`.
 */

/** Registers the `router.runInput` handler. Returns a function that removes it. */
export function registerSessionChannelSkills(s: Services): () => void {
  const log = s.logger.child({ component: 'channel-skills' })
  const placeName = skillPlaceNamer(s)
  return s.hooks.onTransform(runInput, async (payload) => {
    try {
      const { event, session } = payload
      const place = await placeOfEvent(event, s.chat)
      const label = placeLabeler({ chat: s.chat, placeName })
      if (session.data.meta?.role === 'router') {
        if (!place) return payload
        const entry = await routerChannelSkillsEntry({ skills: s.skills, label }, place)
        return entry ? { ...payload, entries: [...payload.entries, entry] } : payload
      }
      if (place) await rememberPlaces(s, session.id, [place])
      const current = place ? await s.sessions.require(session.id) : session
      const places = await placesOfSession(s, current)
      if (!places.length) return payload
      const employee = await s.directory.employees.get(session.data.employeeId)
      const linked = await s.records.linked({ kind: 'session', id: session.id }, { direction: 'out', kind: 'project' })
      const projectIds = [
        ...new Set([...linked.map((l) => l.record.id), ...(employee ? await assignedProjectsOf(s, employee) : [])]),
      ]
      const entry = await channelSkillsEntry({ ...s, label }, session.id, { places, projectIds })
      return entry ? { ...payload, entries: [...payload.entries, entry] } : payload
    } catch (err) {
      // A convenience: the delivery goes ahead without it (skills.list still answers).
      log.warn('could not add the channel skills to a run', { eventId: payload.event.id, err: errorMessage(err) })
      return payload
    }
  })
}
