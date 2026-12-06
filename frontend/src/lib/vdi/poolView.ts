// Pool shape of the VDI admin routes (roadmap#285): the row and how many
// desktops sit in each state.
import type { VdiPool } from "@prisma/client"

const HELD = new Set(["assigned", "in_use"])

export function poolView(pool: VdiPool, desktops: Array<{ state: string }>) {
  const count = (pred: (s: string) => boolean) => desktops.filter(d => pred(d.state)).length
  return {
    ...pool,
    counts: {
      total: desktops.length,
      ready: count(s => s === "ready"),
      assigned: count(s => HELD.has(s)),
      inUse: count(s => s === "in_use"),
      provisioning: count(s => s === "provisioning"),
      error: count(s => s === "error"),
      deleting: count(s => s === "deleting"),
    },
  }
}
