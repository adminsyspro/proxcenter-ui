/**
 * Did Proxmox start the copy we stopped waiting for?
 *
 * Proxmox carries on with a remote_migrate whose answer never reached us (a
 * slow API, a reset, a crash between the POST and the row update). Taking
 * that for "nothing was copied" closed the move as failed while the guest
 * went to the target cluster outside any vDC and its source was deleted
 * (lab, 03/12). The move is told by the qmigrate task of its guest on the
 * source node, started since the move was dispatched.
 */

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

/**
 * Budget of the remote_migrate POST: Proxmox answers in under a second when
 * it is not busy. Kept well under the 60 s a reverse proxy gives a request,
 * with room for the look-up of a copy whose answer came too late.
 */
export const REMOTE_MIGRATE_POST_TIMEOUT_MS = 30_000

/** A refusal Proxmox gave in so many words: the copy did not start. */
export function isPveRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode

  return typeof status === 'number' && status >= 400 && status < 500
}

export type DispatchedCopy =
  | { state: 'started'; upid: string }
  | { state: 'not-started' }
  | { state: 'unknown' }

/**
 * Look for the qmigrate task of `vmid` on `node` started at or after
 * `sinceEpoch` (seconds). `attempts` reads, `delayMs` apart: the task can
 * show up a moment after the POST it answers.
 */
export async function findDispatchedCopy(
  conn: ProxmoxClientOptions,
  node: string,
  vmid: number,
  sinceEpoch: number,
  { attempts = 3, delayMs = 2_000 }: { attempts?: number; delayMs?: number } = {},
): Promise<DispatchedCopy> {
  let listed = false
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs))
    try {
      const tasks = await pveFetch<any[]>(
        conn,
        `/nodes/${encodeURIComponent(node)}/tasks?vmid=${vmid}&typefilter=qmigrate&source=all&since=${sinceEpoch}&limit=20`,
      )
      listed = true
      const hit = (tasks || [])
        .filter((t) => t?.type === 'qmigrate' && String(t?.id) === String(vmid) && typeof t?.upid === 'string' && Number(t?.starttime ?? 0) >= sinceEpoch)
        .sort((a, b) => Number(b.starttime ?? 0) - Number(a.starttime ?? 0))[0]
      if (hit) return { state: 'started', upid: hit.upid }
    } catch {
      // Not readable now: an answer for this read is unknown, not "none".
    }
  }

  return listed ? { state: 'not-started' } : { state: 'unknown' }
}
