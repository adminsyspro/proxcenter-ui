/**
 * What the licences count, and the rules on it (neutral module: client and
 * server): Proxmox nodes, Kubernetes nodes, VDI users connected at the same
 * time. Only the VDI has rules of its own; the nodes keep those they had.
 */
export const USAGE_KINDS = ["proxmox", "kubernetes", "vdi"] as const
export type UsageKind = (typeof USAGE_KINDS)[number]

/** The scope of the primary licence among the Proxmox ones; the other kinds have one scope, the empty one. */
export const PRIMARY_SCOPE = "primary"

/** Share of the licensed quantity from which it is said to be near. */
export const NEAR_RATIO = 0.8
/** Above the licence this many days of the last `OVER_WINDOW_DAYS`, today included: no pool is created nor grown any more. */
export const OVER_DAYS = 10
export const OVER_WINDOW_DAYS = 30
/** Once the VDI key has ended, everything goes on for this long. */
export const GRACE_DAYS = 30
export const HISTORY_DAYS = 365

const DAY_MS = 86_400_000

/** One day (UTC, YYYY-MM-DD), its highest level, and the largest quantity licensed then (null: no limit known). */
export type UsageDay = { day: string; peak: number; licensed: number | null }

export type UsageLevel = "ok" | "near" | "over"

/** `licensed`: null when there is no limit to compare with. */
export function usageLevel(used: number, licensed: number | null): UsageLevel {
  if (licensed === null) return "ok"
  if (used > licensed) return "over"
  return used >= licensed * NEAR_RATIO ? "near" : "ok"
}

export const dayOf = (at: Date): string => at.toISOString().slice(0, 10)
export const daysBefore = (at: Date, days: number): Date => new Date(at.getTime() - days * DAY_MS)

/**
 * The days of the last `window`, today included, above the licence they had,
 * and above `licensed`, that of now: a larger one frees at once, and a smaller
 * one makes no fault of the days before it.
 */
export function daysOver(days: UsageDay[], licensed: number | null, now: Date, window = OVER_WINDOW_DAYS): number {
  if (licensed === null) return 0
  const first = dayOf(daysBefore(now, window - 1))
  return days.filter(d => d.day >= first && d.licensed !== null && d.peak > d.licensed && d.peak > licensed).length
}

/** An option key: the quantity it carries (0: none), and when it ends (null: not said). */
export type UsageTerm = { quantity: number; until: string | null }

export type VdiLicence = {
  /** null: the key carries no quantity. */
  licensed: number | null
  level: UsageLevel
  overDays: number
  until: string | null
  term: "running" | "grace" | "ended"
  /** Why no pool may be created nor grown, if so. Sessions, desktops and updates always go on. */
  growthRefused: "licence_ended" | "licence_over" | null
}

export function vdiLicence(term: UsageTerm, usage: { now: number; days: UsageDay[] }, at: Date): VdiLicence {
  const licensed = term.quantity > 0 ? term.quantity : null
  const overDays = daysOver(usage.days, licensed, at)
  const end = term.until === null ? Number.NaN : Date.parse(term.until)
  const state = !(at.getTime() > end) ? "running" : at.getTime() > end + GRACE_DAYS * DAY_MS ? "ended" : "grace"
  return {
    licensed, overDays, until: term.until, term: state,
    level: usageLevel(usage.now, licensed),
    growthRefused: state === "ended" ? "licence_ended" : overDays >= OVER_DAYS ? "licence_over" : null,
  }
}
