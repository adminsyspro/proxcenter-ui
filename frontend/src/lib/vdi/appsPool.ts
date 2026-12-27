/**
 * A pool of type `apps`: shared Windows Servers that host published
 * applications. Its desktops are servers, never assigned to a user.
 */
import type { VdiPool } from "@prisma/client"

export const isApps = (pool: Pick<VdiPool, "type">) => pool.type === "apps"

/** `build`: the oldest Windows Server taken (2019). */
export const APPS_LIMITS = { servers: 20, sessions: 100, defaultSessions: 10, build: 17763, trialWarningDays: 14 } as const
