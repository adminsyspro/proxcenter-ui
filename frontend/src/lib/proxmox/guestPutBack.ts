// src/lib/proxmox/guestPutBack.ts
// A rollback, a clone or a restore writes the config of another time from
// inside its Proxmox task. What the caller may not change is written back once
// that task is over, and held meanwhile: an operation started before then goes
// by the value held, not by the one the guest shows for a moment.
import { after } from 'next/server'

import { safeLog } from '@/lib/log/sanitize'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { GUEST_TASK_WAIT } from '@/lib/proxmox/guestTask'
import { isVmConfigNotFoundError, locateVmInCluster } from '@/lib/proxmox/locateVm'
import { waitForTask } from '@/lib/proxmox/tasks'
import { isPveRefusal } from '@/lib/vdc/move/dispatched'

export interface PutBackTarget {
  conn: ProxmoxClientOptions
  connectionId: string
  /** The guest the task writes. */
  vmid: string | number
  /** The node that runs the task. */
  taskNode: string
  configPath: string
}

type Hold<V> = { value: V }
// On globalThis: every copy of this module in the server shares them. In memory, like nicHold.
const shared = globalThis as { __pcGuestHolds?: Map<string, Map<string, Hold<unknown>[]>> }
const keyOf = (connectionId: string, vmid: string | number) => `${connectionId}:${Number(vmid)}`

/** The values of one kind being put back, by guest. */
export function guestHolds<V>(kind: string) {
  const kinds = (shared.__pcGuestHolds ??= new Map())
  if (!kinds.has(kind)) kinds.set(kind, new Map())
  const holds = kinds.get(kind) as Map<string, Hold<V>[]>

  return {
    held: (connectionId: string, vmid: string | number) => holds.has(keyOf(connectionId, vmid)),
    /** The oldest one: the value the guest had before any operation in progress. */
    get: (connectionId: string, vmid: string | number): V | undefined => holds.get(keyOf(connectionId, vmid))?.[0].value,
    hold(connectionId: string, vmid: string | number, value: V): () => void {
      const key = keyOf(connectionId, vmid)
      const hold: Hold<V> = { value }
      holds.set(key, [...(holds.get(key) ?? []), hold])
      return () => {
        const left = (holds.get(key) ?? []).filter(h => h !== hold)
        if (left.length > 0) holds.set(key, left)
        else holds.delete(key)
      }
    },
    clear: () => holds.clear(),
  }
}

/** What to write over a config to put the kept value back, null when it is there. */
export type MissingFrom = (config: Record<string, unknown> | null) => Record<string, string> | null

/** Runs the Proxmox call that starts the task, then writes back what is missing once the task is over. */
export async function askThenPutBack<T>(
  target: PutBackTarget,
  missing: MissingFrom,
  { label, free, ask }: { label: string; free: () => void; ask: () => Promise<T> },
): Promise<T> {
  const correct = (upid: unknown) => after(() => putBack(target, missing, label, upid).finally(free))
  try {
    const upid = await ask()
    correct(upid)
    return upid
  } catch (err) {
    // Refused, Proxmox wrote nothing; unanswered, it may have.
    if (isPveRefusal(err)) free()
    else correct(null)
    throw err
  }
}

/** The config path of a guest that left its node meanwhile, null when the cluster has it nowhere else. */
async function movedConfigPath(conn: ProxmoxClientOptions, path: string, vmid: string | number): Promise<string | null> {
  const [, , node, type] = path.split('/')
  const found = await locateVmInCluster(conn, vmid, type === 'lxc' ? 'lxc' : 'qemu')
  if (!found || encodeURIComponent(found.node) === node) return null
  return `/nodes/${encodeURIComponent(found.node)}/${type}/${encodeURIComponent(String(vmid))}/config`
}

/** Also after a failed task: the config may be written already. A locked guest is tried again until its lock goes. */
async function putBack({ conn, taskNode, configPath, vmid }: PutBackTarget, missing: MissingFrom, label: string, upid: unknown): Promise<void> {
  const until = Date.now() + GUEST_TASK_WAIT.timeoutMs
  let path = configPath
  if (upid) await waitForTask(conn, taskNode, String(upid), GUEST_TASK_WAIT).catch(() => undefined)
  for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
    try {
      const config = await pveFetch<Record<string, unknown>>(conn, path)
      if (config?.lock) throw new Error(`the guest is locked (${config.lock})`)
      const changes = missing(config)
      if (!changes) return
      await pveFetch(conn, path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...changes, ...(config?.digest ? { digest: String(config.digest) } : {}) }).toString(),
      })
      return
    } catch (err) {
      if (isVmConfigNotFoundError(err)) {
        const moved = await movedConfigPath(conn, path, vmid)
        if (!moved) return
        path = moved
      }
      if (Date.now() >= until) {
        console.error(`[${label}] vmid=${safeLog(vmid)} not put back: ${safeLog(err instanceof Error ? err.message : err)}`)
        return
      }
    }
    await new Promise(resolve => setTimeout(resolve, wait))
  }
}
