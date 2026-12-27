/**
 * A pool of type `apps`: shared Windows Servers that host published
 * applications. Its desktops are servers, never assigned to a user.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

import type { ServerInfo } from "./windowsGuest"

export const isApps = (pool: Pick<VdiPool, "type">) => pool.type === "apps"

/** `build`: the oldest Windows Server taken (2019). */
export const APPS_LIMITS = { servers: 20, sessions: 100, defaultSessions: 10, build: 17763, trialWarningDays: 14 } as const

/** What a server said at its last look, checked before it was stored (appsServers.ts); null before the first one, or for anything else. */
export function storedInfo({ serverInfo }: Pick<VdiDesktop, "serverInfo">): ServerInfo | null {
  const info = serverInfo as Partial<ServerInfo> | null
  return Array.isArray(info?.sessions) ? (info as ServerInfo) : null
}

/** How many people were signed in to these servers at their last look. One being destroyed no longer counts. */
export const seenSessions = (servers: Array<Pick<VdiDesktop, "state" | "serverInfo">>) =>
  servers.filter(d => d.state !== "deleting").reduce((sum, d) => sum + (storedInfo(d)?.sessions.length ?? 0), 0)
