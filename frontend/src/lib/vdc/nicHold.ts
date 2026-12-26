/**
 * Keeps a vDC guest stopped while Proxmox writes its NICs (clone, restore,
 * rollback, move) until they are back inside the vDC (see nativeVlan.ts): a guest
 * started in between would run on networks its tenant is not given.
 *
 * Several operations may hold one guest, each frees its own hold only. A hold
 * whose correction failed stays, and the next start by the tenant corrects the
 * NICs first. In memory, like the vDC reservations: after a restart, the NICs
 * left open show in the provider's list (openNics.ts).
 */

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { getCurrentTenantId } from '@/lib/tenant'

import { isPveRefusal } from './move/dispatched'
import { limitGuestNics } from './nativeVlan'
import { getAllowedNetworksForTenant } from './vnets'

/** Ends a hold: corrected, or not for the reason given. A later success still frees it. */
export type EndHold = (error?: string) => void

type Hold = { failed: boolean; over: Promise<void> }

const g = globalThis as { __pcNicHolds?: Map<string, Set<Hold>> }
const store = (g.__pcNicHolds ??= new Map<string, Set<Hold>>())

const keyOf = (connectionId: string, vmid: string | number) => `${connectionId}:${Number(vmid)}`

function free(key: string, hold: Hold): void {
  const holds = store.get(key)
  holds?.delete(hold)
  if (holds?.size === 0) store.delete(key)
}

export function holdGuestNics(connectionId: string, vmid: string | number): EndHold {
  const key = keyOf(connectionId, vmid)
  let settle = () => {}
  const hold: Hold = { failed: false, over: new Promise(resolve => { settle = resolve }) }
  store.set(key, (store.get(key) ?? new Set()).add(hold))
  return error => {
    if (error) hold.failed = true
    else free(key, hold)
    settle()
  }
}

/** Runs the Proxmox call a hold was taken for: refused, it writes nothing; unanswered, it may have. */
export async function askProxmox<T>(end: EndHold | null, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask()
  } catch (err: any) {
    end?.(isPveRefusal(err) ? undefined : String(err?.message ?? err))
    throw err
  }
}

/** After a failed task: held on, unless the guest it was to write does not exist. */
export async function endAfterFailedTask(end: EndHold, conn: ProxmoxClientOptions, configPath: string, reason: string): Promise<void> {
  let gone = false
  try {
    await pveFetch(conn, configPath)
  } catch (err: any) {
    gone = /does not exist/i.test(String(err?.message ?? err))
  }
  end(gone ? undefined : reason)
}

export function nicsHeld(connectionId: string, vmid: string | number): 'pending' | 'failed' | null {
  const holds = store.get(keyOf(connectionId, vmid))
  if (!holds) return null
  return [...holds].some(hold => !hold.failed) ? 'pending' : 'failed'
}

/** Resolves once every operation holding the guest now is over, corrected or not. */
export async function nicsSettled(connectionId: string, vmid: string | number): Promise<void> {
  await Promise.all([...store.get(keyOf(connectionId, vmid)) ?? []].map(hold => hold.over))
}

/** Why the guest may not run now, else null. Corrects first the NICs a former operation left open. */
export async function runRefusal(guest: {
  conn: ProxmoxClientOptions
  connectionId: string
  type: string
  node: string
  vmid: string
}): Promise<string | null> {
  const { conn, connectionId, type, node, vmid } = guest
  const key = keyOf(connectionId, vmid)
  if (nicsHeld(connectionId, vmid) === 'failed') {
    // The provider runs a guest as it is: no vDC limits what it does.
    const networks = await getAllowedNetworksForTenant(await getCurrentTenantId(), connectionId)
    if (networks === null) return null
    const failed = [...store.get(key) ?? []]
    const error = await limitGuestNics({
      conn, node, networks, logTag: `[start-network] vmid=${Number(vmid)}`,
      configPath: `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/config`,
    })
    if (error) return 'The network interfaces of this guest could not be limited to its vDC, try again later'
    failed.filter(hold => hold.failed).forEach(hold => free(key, hold))
  }
  return nicsHeld(connectionId, vmid) ? 'The network interfaces of this guest are still being set up, try again in a few seconds' : null
}

/** Test seam. */
export function resetNicHolds(): void {
  store.clear()
}
