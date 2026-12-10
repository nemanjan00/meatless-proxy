import { errorMessage } from '@mp/core'
import type { WorkerHandle } from '@mp/queue'
import type { Services } from './services.ts'

/**
 * The skill tree (docs/spec.md "Skill folders"): every change to a skill or pack record re-syncs it at once (the
 * tree watches the bus, see services.ts); this repeatable job also rebuilds it from the records at start and every
 * `SKILL_TREE_RECONCILE_MINUTES`, so a sync lost to a crash or a change made by another instance is caught up.
 * Records are the source of truth: the job only writes what differs and deletes what no record wants.
 */
export const SKILL_TREE_QUEUE = 'skill-tree'
export const SKILL_TREE_JOB_ID = 'skill-tree-reconcile'
/** How often the tree is rebuilt from the records besides the syncs on change. */
export const SKILL_TREE_RECONCILE_MS = 30 * 60_000

/**
 * One reconcile: first employees' own `/skills` directories from before the tree are moved to `/my-skills` (once;
 * the tree hides them), then the tree is synced.
 */
export async function reconcileSkillTree(s: Services) {
  const employees = await s.directory.employees.list()
  await s.files.moveOwnSkillsDirs({ owners: employees.items.map((e) => e.id) })
  return s.skillTree.reconcile()
}

/** Starts the repeatable reconcile job and its processor; the first run is right away. */
export function startSkillTreeKeeper(s: Services, opts: { everyMs?: number } = {}): WorkerHandle {
  const log = s.logger.child({ component: 'skill-tree' })
  const run = async () => {
    const r = await reconcileSkillTree(s)
    if (r.errors.length) log.warn('skill tree: some files could not be synced', { count: r.errors.length })
  }
  const handle = s.queue.process(SKILL_TREE_QUEUE, run, { concurrency: 1 })
  run().catch((err) => log.error('could not sync the skill tree', { err: errorMessage(err) }))
  s.queue
    .add(SKILL_TREE_QUEUE, {}, { jobId: SKILL_TREE_JOB_ID, repeatEveryMs: opts.everyMs ?? SKILL_TREE_RECONCILE_MS })
    .catch((err) => log.error('could not start the skill tree reconcile', { err: errorMessage(err) }))
  return handle
}
