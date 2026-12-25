/**
 * The VM of a desktop, for the routes that act on it (roadmap#285): which VM
 * the VMID names right now, and whose turn it is to talk to its guest agent.
 */
import type { PveConn } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'
import { isVmConfigNotFoundError, locateVmInCluster } from '@/lib/proxmox/locateVm'

import { unlessAborted } from './infrastructure'
import { logVdiFailure } from './log'
import { readGuests } from './reconcilerRuntime'

export type DesktopVm = { id: string; vmid: number; node: string; name: string }
export type OwnVm =
  /** `uptime`: seconds since the VM was started, null when Proxmox did not say. */
  | { own: true; node: string; status: string; uptime: number | null }
  /** `foreign`: another VM has the VMID. Not foreign: Proxmox did not say whose it is. Both are logged. */
  | { own: false; foreign: boolean }

/** The inventory only saves a detour: a hung one is not waited for. */
const INVENTORY_LIMIT_MS = 3_000

/**
 * Is the VM under this VMID the desktop's? Asked of Proxmox itself, once: a
 * VMID given to another VM keeps its old name in the inventory cache for
 * minutes. The cache only tells the node, so an unreadable inventory closes
 * nothing; a VM that has left that node is looked for in the cluster, asked
 * again there, and its node stored. Without a proof nothing may be started,
 * opened, captured or asked.
 */
export async function ownVm(conn: PveConn, connectionId: string, desktop: DesktopVm, signal: AbortSignal): Promise<OwnVm> {
  const what = `VM of desktop ${desktop.id} (VMID ${desktop.vmid})`
  try {
    const inventory = await unlessAborted(readGuests(connectionId), AbortSignal.any([signal, AbortSignal.timeout(INVENTORY_LIMIT_MS)])).catch(() => null)
    let node = inventory?.get(desktop.vmid)?.node ?? desktop.node
    const read = () => pveFetch<{ name?: string; status?: string; uptime?: number } | null>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${desktop.vmid}/status/current`, { signal })
    const current = await read().catch(async (e: unknown) => {
      const moved = isVmConfigNotFoundError(e) ? await unlessAborted(locateVmInCluster(conn, desktop.vmid), signal) : null
      if (!moved || moved.node === node) throw e
      node = moved.node
      return read()
    })
    if (typeof current?.name !== 'string' || typeof current.status !== 'string') throw new Error('its name or state is missing from the answer')
    if (current.name === desktop.name) {
      if (node !== desktop.node) {
        await prisma.vdiDesktop.updateMany({ where: { id: desktop.id }, data: { node } })
          .catch((e: unknown) => logVdiFailure(`node of desktop ${desktop.id} not stored`, e))
      }
      return { own: true, node, status: current.status, uptime: typeof current.uptime === 'number' ? current.uptime : null }
    }
    logVdiFailure(`${what} refused`, `another VM has this VMID: ${current.name}`)
    return { own: false, foreign: true }
  } catch (e: unknown) {
    logVdiFailure(`${what} could not be recognised`, e)
    return { own: false, foreign: false }
  }
}

// On globalThis: Next dev may give two routes their own copy of this module.
const KEY = Symbol.for('proxcenter.vdiAgentTurns')
const g = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>
const turns = g[KEY] ?? (g[KEY] = new Map<string, Promise<unknown>>())

/** For tests. */
export function _agentTurns(): number {
  return turns.size
}

/**
 * Runs `work` once every earlier one on the same desktop is over: two commands
 * at once in one guest agent lose answers. The wait ends, by a rejection, as
 * soon as `signal` fires, and `work` is then never started.
 * In this process only: with two ProxCenter the lock taken in Windows by the
 * scripts, and the conditional updates of the row, keep them apart.
 */
export async function inAgentTurn<T>(desktopId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const before = turns.get(desktopId) ?? Promise.resolve()
  const mine = before.then(() => {
    signal.throwIfAborted()
    return work()
  })
  const over = mine.catch(() => {})
  turns.set(desktopId, over)
  void over.then(() => { if (turns.get(desktopId) === over) turns.delete(desktopId) })
  return unlessAborted(mine, signal)
}
