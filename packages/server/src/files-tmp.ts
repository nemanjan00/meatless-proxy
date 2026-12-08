import { errorMessage } from '@mp/core'
import type { WorkerHandle } from '@mp/queue'
import type { Services } from './services.ts'

/**
 * Expiring files under each employee's `/tmp` (docs/spec.md#employee-filesystem). A repeatable queue
 * job sweeps them, so with several app instances one sweeps at a time; a sweep that overlaps another
 * anyway (a slow one, a restart) is still safe: it skips what changed or is already gone.
 */
export const FILES_TMP_QUEUE = 'files-tmp'
export const FILES_TMP_JOB_ID = 'files-tmp-sweep'

/** One sweep over every employee's `/tmp`. */
export async function sweepTmpFiles(s: Services, now = s.clock.now()): Promise<{ deleted: number }> {
  const employees = await s.directory.employees.list()
  return s.files.sweepTmp({ owners: employees.items.map((e) => e.id), now })
}

/** Starts the repeatable sweep job and its processor. */
export function startTmpSweeper(s: Services, opts: { everyMs?: number } = {}): WorkerHandle {
  const log = s.logger.child({ component: 'files' })
  const handle = s.queue.process(
    FILES_TMP_QUEUE,
    async () => {
      const { deleted } = await sweepTmpFiles(s)
      if (deleted) log.info('expired files deleted', { count: deleted })
    },
    { concurrency: 1 },
  )
  s.queue
    .add(
      FILES_TMP_QUEUE,
      {},
      { jobId: FILES_TMP_JOB_ID, repeatEveryMs: opts.everyMs ?? s.config.FILES_TMP_SWEEP_MINUTES * 60_000 },
    )
    .catch((err) => log.error('could not start the expired files sweep', { err: errorMessage(err) }))
  return handle
}
