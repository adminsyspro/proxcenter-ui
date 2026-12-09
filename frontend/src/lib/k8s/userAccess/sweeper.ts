/**
 * Periodic check of the personal kubectl accesses.
 *
 * The hooks (hooks.ts) follow the changes ProxCenter makes on purpose. This
 * sweep is what covers everything else: a role assignment that expires on its
 * own, rights rewritten by an SSO group sync at sign-in, a membership removed
 * from another screen, a token past its lifetime, and whatever a cluster
 * could not be told earlier. Every access is compared with the rights of its
 * user now; the cluster is called only for the ones that differ. Then each
 * cluster concerned is read (a few list calls) to put back what was changed
 * there by hand: a binding edited or added, a token Secret, an orphan account.
 *
 * Timer discipline of sessionSweeper.ts: an in-flight guard, unref(), an error
 * path that never throws. Safe on every HA replica: the corrections are
 * idempotent, and with no access recorded a pass is one empty read.
 */
import { enforceEvery, syncEvery } from './service'

export const USER_ACCESS_SWEEP_INTERVAL_MS = 2 * 60 * 1000

/** Rights first (what ProxCenter says), then each cluster (what it really holds). */
async function checkEverything(): Promise<{ checked: number; failed: number }> {
  const rights = await syncEvery('periodic check')
  const clusters = await enforceEvery()
  return { checked: rights.checked + clusters.checked, failed: rights.failed + clusters.failed }
}

export interface UserAccessSweeperOptions {
  intervalMs?: number
  sync?: () => Promise<{ checked: number; failed: number }>
}

/** @returns A stop() function, safe to call multiple times. */
export function startUserAccessSweeper(options: UserAccessSweeperOptions = {}): () => void {
  const { intervalMs = USER_ACCESS_SWEEP_INTERVAL_MS, sync = checkEverything } = options
  let stopped = false
  let inFlight = false

  const sweep = () => {
    if (stopped || inFlight) return
    inFlight = true
    sync()
      .then(
        (r) => { if (r.failed > 0) console.warn(`[k8s-user-access] ${r.failed} of ${r.checked} access(es) could not be put in step, tried again at the next pass`) },
        (err) => { console.error('[k8s-user-access] periodic check failed (non-fatal):', err instanceof Error ? err.message : 'unknown error') },
      )
      .finally(() => { inFlight = false })
  }

  const timer = setInterval(sweep, intervalMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()

  return function stop() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }
}
