// Pool shape of the VDI admin routes (roadmap#285): the row and how many
// desktops sit in each state. The certificate of a desktop only tells whether it
// is prepared for RDP: it is not in the answer.
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { isApps } from "./appsPool"
import { isPrepared } from "./assign"
import { isStuck } from "./stuck"

const HELD = new Set(["assigned", "in_use"])

/** What poolView reads of a desktop. */
export const COUNTED = { id: true, name: true, state: true, error: true, prepStep: true, rdpCertFingerprint: true, maintenanceAt: true } satisfies Prisma.VdiDesktopSelect

export function poolView(pool: VdiPool, desktops: Array<Pick<VdiDesktop, keyof typeof COUNTED>>) {
  const count = (pred: (s: string) => boolean) => desktops.filter(d => pred(d.state)).length
  // A server being destroyed is neither one too many nor in maintenance.
  const servers = desktops.filter(d => d.state !== "deleting")
  return {
    ...pool,
    /** Pool of applications: lowering their number deletes none, `extra` says how many are above it. */
    servers: isApps(pool) ? { extra: Math.max(0, servers.length - pool.maxSize), maintenance: servers.filter(d => d.maintenanceAt !== null).length } : null,
    counts: {
      total: desktops.length,
      ready: count(s => s === "ready"),
      assigned: count(s => HELD.has(s)),
      inUse: count(s => s === "in_use"),
      provisioning: count(s => s === "provisioning"),
      // One in error may have failed after its certificate was stored.
      prepared: desktops.filter(d => d.state !== "error" && isPrepared(d)).length,
      error: count(s => s === "error"),
      deleting: count(s => s === "deleting"),
    },
    /** Their VM is gone, their computer cannot leave the domain: what a pool being deleted may wait for. */
    stuckComputers: desktops.filter(isStuck).map(d => ({ id: d.id, name: d.name })).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
  }
}
