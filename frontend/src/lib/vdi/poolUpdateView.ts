/**
 * Where the update of a pool stands (roadmap#285), read from its rows: for the
 * reconciler, which makes it advance (poolUpdate.ts), and for the screens.
 */
import type { Prisma, VdiDesktop, VdiPool, VdiPoolUpdate } from "@prisma/client"

import { isApps, storedInfo } from "./appsPool"
import { hadAccount, HELD_STATES } from "./assign"
import { WAITS_FOR_DIRECTORY } from "./stuck"

type Pool = Pick<VdiPool, "type" | "templateVmid" | "minSize" | "maxSize" | "spareCount">
/** What is read of a desktop to say it. */
export const REPLACED = {
  state: true, error: true, assignedVdiUserId: true, templateVmid: true, windowsPasswordEnc: true, windowsAccount: true, windowsAccountSid: true,
  lastSessionEndAt: true, maintenanceAt: true, updateId: true, serverInfo: true, serverSeenAt: true,
} satisfies Prisma.VdiDesktopSelect
export type Replaced = Pick<VdiDesktop, keyof typeof REPLACED>

/** Those whose update is not over. */
export const ACTIVE = ["scheduled", "running"]

const LIVE_STATES = ["provisioning", "ready", ...HELD_STATES]

/** How many desktops the pool is to be given, none or less when it has enough. */
export function missingDesktops(pool: Pool & { desktops: Replaced[] }): number {
  const live = pool.desktops.filter(d => LIVE_STATES.includes(d.state))
  const errors = pool.desktops.filter(d => d.state === "error").length
  const held = live.filter(d => HELD_STATES.includes(d.state)).length
  const target = Math.min(pool.maxSize, Math.max(pool.minSize, held + pool.spareCount))
  // One that carried an account is never handed out (FREE): no use as a reserve, but its VM takes a place.
  const spent = live.filter(d => d.state === "ready" && hadAccount(d)).length
  return Math.min(target - (live.length - spent), pool.maxSize - live.length - errors)
}

const isOld = (pool: Pick<VdiPool, "templateVmid">, d: Replaced) => d.templateVmid !== pool.templateVmid
const nobodyHadIt = (d: Replaced) => d.assignedVdiUserId === null && !hadAccount(d)

/** A desktop of another version that nobody has, or a server of one. */
export const isReplaceable = (pool: Pick<VdiPool, "templateVmid">, d: Replaced) => isOld(pool, d) && d.state === "ready" && nobodyHadIt(d)

/** One of another version that failed before anybody had it. Not one whose VM is missing: it may come back, with people on it if it is a server. */
export const isBroken = (pool: Pick<VdiPool, "templateVmid">, d: Replaced) => isOld(pool, d) && failedUnused(d)
const failedUnused = (d: Replaced) => d.state === "error" && d.error !== "vm_missing" && nobodyHadIt(d) && d.lastSessionEndAt === null

/** One of the very version that failed before this update began: it was asked for again, and it takes the place of another. */
export const isLeftover = (pool: Pick<VdiPool, "templateVmid">, u: Pick<VdiPoolUpdate, "startedAt">, d: Replaced & Pick<VdiDesktop, "createdAt">) =>
  !isOld(pool, d) && failedUnused(d) && u.startedAt !== null && d.createdAt < u.startedAt

/** Destroyed by the update, not by somebody else, and still there: it takes the place, the quota and the name of the next one. Not one whose VM is gone, and that only waits for its directory. */
export const isBeingReplaced = (d: Pick<VdiDesktop, "state" | "error" | "updateId">) =>
  d.state === "deleting" && d.updateId !== null && !WAITS_FOR_DIRECTORY.includes(d.error ?? "")

/** What is still to be replaced, and what is being: given back to Proxmox, not cloned again yet, or not ready yet. */
export function progress(pool: Pool & { desktops: Replaced[] }) {
  const { desktops } = pool
  const left = desktops.filter(d => isReplaceable(pool, d) || isBroken(pool, d) || (isOld(pool, d) && d.state === "provisioning")).length
  const underway = Math.max(0, missingDesktops(pool)) + desktops.filter(d => !isOld(pool, d) && d.state === "provisioning").length
  return { left, underway, destroying: desktops.filter(isBeingReplaced).length }
}

/** `waitsFor`: people signed in to the servers that are to go next. */
export type UpdateView = {
  id: string; state: string; version: number; fromVersion: number | null; startAt: Date; sessions: string; keepOpen: number
  total: number; done: number; waitsFor: number; error: string | null
}

/** Null for one that is over and went well, or that was cancelled: there is nothing to say. */
export function updateView(pool: Pool & { desktops: Replaced[] }, u: VdiPoolUpdate | undefined): UpdateView | null {
  if (!u || !(ACTIVE.includes(u.state) || u.state === "stopped")) return null
  const { left, underway } = progress(pool)
  const total = u.total ?? 0
  const people = (d: Replaced) => storedInfo(d)?.sessions.length ?? 0
  const servers = isApps(pool) && u.state === "running" ? pool.desktops.filter(d => isReplaceable(pool, d)) : []
  const leaving = servers.filter(d => d.maintenanceAt !== null)
  // The last one open is waited for before its maintenance.
  const next = leaving.length > 0 || underway > 0 ? leaving : servers.sort((a, b) => people(a) - people(b)).slice(0, 1)
  return {
    id: u.id, state: u.state, version: u.version, fromVersion: u.fromVersion, startAt: u.startAt, sessions: u.sessions, keepOpen: u.keepOpen, error: u.error,
    total, done: Math.min(total, Math.max(0, total - left - underway)),
    waitsFor: next.reduce((sum, d) => sum + people(d), 0),
  }
}
