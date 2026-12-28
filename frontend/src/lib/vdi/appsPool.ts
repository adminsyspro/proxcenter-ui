/**
 * A pool of type `apps`: shared Windows Servers that host published
 * applications. Its desktops are servers, never assigned to a user.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

import type { ReconcilerGuest } from "./reconciler"
import type { ServerInfo } from "./windowsGuest"

export const isApps = (pool: Pick<VdiPool, "type">) => pool.type === "apps"

/** `build`: the oldest Windows Server taken (2019). */
export const APPS_LIMITS = { servers: 20, apps: 50, sessions: 100, defaultSessions: 10, build: 17763, trialWarningDays: 14 } as const

/** A server is looked at once a minute: past this, what it said is old. The screens and the routes go by the same. */
export const LOOK_OLD_MS = 5 * 60_000

/** For the details of an audit row about a failure: the texts are not those of a desktop. */
export const ofServer = (pool: Pick<VdiPool, "type">) => (isApps(pool) ? { server: true } : {})

/** What a server said at its last look, checked before it was stored (appsServers.ts); null before the first one, or for anything else. */
export function storedInfo({ serverInfo }: Pick<VdiDesktop, "serverInfo">): ServerInfo | null {
  const info = serverInfo as Partial<ServerInfo> | null
  return Array.isArray(info?.sessions) ? (info as ServerInfo) : null
}

type Look = Pick<VdiDesktop, "serverInfo" | "serverSeenAt">
type Guests = Map<number, ReconcilerGuest> | null

export const seenLately = ({ serverSeenAt }: Pick<Look, "serverSeenAt">) => serverSeenAt !== null && Date.now() - serverSeenAt.getTime() < LOOK_OLD_MS
/** Did its last look, one that is not old, show people? */
export const peopleSeenLately = (server: Look) => seenLately(server) && (storedInfo(server)?.sessions.length ?? 0) > 0

/**
 * The servers of a pool that people may be on: not one being destroyed, nor one the
 * inventory shows off, by its name too. Null: it says nothing. It is a cache: before
 * servers are destroyed, `peopleSeenLately` counts as well, off or not.
 */
function mayHavePeople<T extends Pick<VdiDesktop, "state" | "vmid" | "name">>(servers: T[], guests: Guests): T[] {
  return servers.filter(d => {
    const shown = guests?.get(d.vmid)
    return d.state !== "deleting" && !(shown?.name === d.name && shown.status === "stopped")
  })
}

/** How many people were signed in to these servers at their last look, those shown off left out. */
export const seenSessions = (servers: Array<Pick<VdiDesktop, "state" | "vmid" | "name" | "serverInfo">>, guests: Guests) =>
  mayHavePeople(servers, guests).reduce((sum, d) => sum + (storedInfo(d)?.sessions.length ?? 0), 0)

/**
 * A server that was ready, and whose VM the inventory no longer shows under its name. It
 * may be running with people on it all the same: Proxmox lists the VMs without a name
 * while its statistics hang, and anybody can rename one.
 */
export const wentMissing = (pool: Pick<VdiPool, "type">, d: Pick<VdiDesktop, "state" | "error" | "rdpCertFingerprint">) =>
  isApps(pool) && d.state === "error" && d.error === "vm_missing" && d.rdpCertFingerprint !== null

/** Is there a server that people may be on, ready or `wentMissing`, that has not said for a while who is? */
export const someSilent = (pool: Pick<VdiPool, "type">, servers: Array<Pick<VdiDesktop, "state" | "error" | "rdpCertFingerprint" | "vmid" | "name" | "serverSeenAt">>, guests: Guests) =>
  mayHavePeople(servers, guests).some(d => (d.state === "ready" || wentMissing(pool, d)) && !seenLately(d))
