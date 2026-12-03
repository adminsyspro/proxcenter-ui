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

/** Where the copy goes: the tunnel a remote migration opens names them. */
export interface CopyTarget {
  node: string
  vmid: number
}

/** How long after its dispatch a copy may start: an offline move shuts its guest down first. */
export const COPY_START_WINDOW_SEC = 15 * 60

// First line of a remote migration log, written once the target answered:
// remote: started tunnel worker 'UPID:pve3-dr:00135ED0:10E44CDD:6B111AF2:qmtunnel:98708:root@pam!root:'
const TUNNEL_RE = /remote: started tunnel worker 'UPID:([^:']+):[^']*?:qmtunnel:(\d+):/

/**
 * Whether the qmigrate task `upid` is the copy to `target`. A migration
 * inside the cluster is a qmigrate of the same guest too: only the tunnel
 * line of a remote migration to the move's own target proves it is ours.
 */
async function isCopyTo(conn: ProxmoxClientOptions, node: string, upid: string, target: CopyTarget): Promise<'yes' | 'no' | 'unknown'> {
  const lines = await pveFetch<{ t?: string }[]>(
    conn,
    `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/log?start=0&limit=10`,
  )
  const text = (lines || []).map((l) => String(l?.t ?? '')).filter((t) => t !== 'no content')
  const tunnel = text.map((t) => TUNNEL_RE.exec(t)).find((m) => m !== null)
  if (tunnel) return tunnel[1] === target.node && Number(tunnel[2]) === target.vmid ? 'yes' : 'no'

  // Nothing logged yet: the remote side may not have answered. Anything else
  // logged first (a migration to another node of the cluster) is not ours.
  return text.length === 0 ? 'unknown' : 'no'
}

/**
 * Look for the copy of `vmid` from `node` to `target`, started in the
 * window after `sinceEpoch` (seconds). `attempts` reads, `delayMs` apart:
 * the task, then its tunnel line, show up a moment after the POST.
 */
export async function findDispatchedCopy(
  conn: ProxmoxClientOptions,
  node: string,
  vmid: number,
  target: CopyTarget,
  sinceEpoch: number,
  { attempts = 3, delayMs = 2_000 }: { attempts?: number; delayMs?: number } = {},
): Promise<DispatchedCopy> {
  let settled = false
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs))
    try {
      const tasks = await pveFetch<any[]>(
        conn,
        `/nodes/${encodeURIComponent(node)}/tasks?vmid=${vmid}&typefilter=qmigrate&source=all&since=${sinceEpoch}&limit=20`,
      )
      const candidates = (tasks || [])
        .filter((t) => {
          const started = Number(t?.starttime ?? 0)

          return t?.type === 'qmigrate' && String(t?.id) === String(vmid) && typeof t?.upid === 'string'
            && started >= sinceEpoch && started <= sinceEpoch + COPY_START_WINDOW_SEC
        })
        .sort((a, b) => Number(b.starttime ?? 0) - Number(a.starttime ?? 0))
      let pending = false
      for (const task of candidates) {
        const verdict = await isCopyTo(conn, node, task.upid, target)
        if (verdict === 'yes') return { state: 'started', upid: task.upid }
        if (verdict === 'unknown') pending = true
      }
      if (!pending) settled = true
    } catch {
      // Not readable now: an answer for this read is unknown, not "none".
    }
  }

  return settled ? { state: 'not-started' } : { state: 'unknown' }
}
