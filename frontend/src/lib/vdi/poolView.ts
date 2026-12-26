// Pool shape of the VDI admin routes (roadmap#285): the row and how many
// desktops sit in each state. The certificate of a desktop only tells whether it
// is prepared for RDP: it is not in the answer.
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { isStuck } from "./forgetComputers"

const HELD = new Set(["assigned", "in_use"])

/** What poolView reads of a desktop. */
export const COUNTED = { id: true, name: true, state: true, error: true, prepStep: true, rdpCertFingerprint: true } satisfies Prisma.VdiDesktopSelect

export function poolView(pool: VdiPool, desktops: Array<Pick<VdiDesktop, keyof typeof COUNTED>>) {
  const count = (pred: (s: string) => boolean) => desktops.filter(d => pred(d.state)).length
  return {
    ...pool,
    counts: {
      total: desktops.length,
      ready: count(s => s === "ready"),
      assigned: count(s => HELD.has(s)),
      inUse: count(s => s === "in_use"),
      provisioning: count(s => s === "provisioning"),
      prepared: desktops.filter(d => d.rdpCertFingerprint !== null && d.prepStep === null).length,
      error: count(s => s === "error"),
      deleting: count(s => s === "deleting"),
    },
    /** Their VM is gone, their computer cannot leave the domain: what a pool being deleted may wait for. */
    stuckComputers: desktops.filter(isStuck).map(d => ({ id: d.id, name: d.name })).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
  }
}
