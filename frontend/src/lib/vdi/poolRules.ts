/**
 * What an administrator decides for a pool about the sessions and the power of its
 * machines (roadmap#285), under the names Horizon gives them. Nothing here reads the
 * database: the screens use it too. sessionRules.ts applies it to the desktops,
 * appsServers.ts to the servers of applications, and the portal cuts an idle session.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

/** `null` is never everywhere, and 0 is at once. In minutes. */
export const RULE_LIMITS = { min: 15, max: 480, appsMax: 15 } as const
/** What the screens offer. */
export const RULE_CHOICES = { idle: [15, 30, 60, 120, 240, 480], signOut: [0, 15, 30, 60, 120, 240, 480], appsSignOut: [0, 1, 5, 15] } as const

export const POWER_POLICIES = ["none", "always_on", "off_after_sign_out"] as const
export type PowerPolicy = (typeof POWER_POLICIES)[number]

export type AppsSignOut = Pick<VdiPool, "appsSignOutMinutes">

/** A new pool. Applications: what every server had before this could be set. */
export const NEW_POOL_RULES = {
  persistent: { idleMinutes: null, signOutMinutes: null, powerPolicy: "none", allowRestart: true },
  apps: { idleMinutes: null, signOutMinutes: 120, appsSignOutMinutes: 1 },
} as const

/** The delay of a pool that Windows applies, as a server remembers it once it is written there. */
const serverRules = ({ appsSignOutMinutes }: AppsSignOut) => String(appsSignOutMinutes ?? "never")
/** What is written in Windows from the settings of its pool, and kept on the server to know when they change. */
export const writtenSettings = (pool: AppsSignOut & Pick<VdiPool, "licenseServer">) => ({ licenseServer: pool.licenseServer, sessionRules: serverRules(pool) })
export type WrittenSettings = ReturnType<typeof writtenSettings>

const RULES = /^(?:never|\d{1,4})$/
/** What `serverRules` was made of; null for a server nothing was written on. */
export function readServerRules(written: string | null): AppsSignOut | null {
  if (written === null || !RULES.test(written)) return null
  return { appsSignOutMinutes: written === "never" ? null : Number(written) }
}

/** "At once" still leaves the time of a page that is loaded again, or of a short cut of the network. */
export const AT_ONCE_MS = 30_000
export const delayMs = (value: number) => Math.max(value * 60_000, AT_ONCE_MS)

/** The delay after the last application, in the registry of a server: 0 is at once, and never is no value at all. */
export const windowsDelays = ({ appsSignOutMinutes }: AppsSignOut) => ({
  appsSignOutMs: appsSignOutMinutes === null ? "" : appsSignOutMinutes * 60_000,
})

/** Older than this, `closingAt` was left by a process that is gone: a shutdown is forced after two minutes. */
export const CLOSING_LIMIT_MS = 3 * 60_000
/** Is ProxCenter signing its user out, or shutting it down? Nobody opens it then. */
export const isClosing = ({ closingAt }: Pick<VdiDesktop, "closingAt">, now = Date.now()) => closingAt !== null && now - closingAt.getTime() < CLOSING_LIMIT_MS

/** Sign its user out, look whether they did it themselves, or shut it down. */
export type RuleStep = "sign_out" | "look" | "shut_down"

/** What the rules of its pool ask for a desktop that its user has left, now; null: nothing. */
export function ruleStep(
  pool: Pick<VdiPool, "signOutMinutes" | "powerPolicy">,
  d: Pick<VdiDesktop, "state" | "lastSessionEndAt" | "signedOutAt" | "shutDownAt">,
  now: number,
): RuleStep | null {
  const left = d.lastSessionEndAt?.getTime()
  if (d.state !== "assigned" || left === undefined) return null
  const done = (at: Date | null) => at !== null && at.getTime() >= left
  if (done(d.shutDownAt)) return null
  const goesOff = pool.powerPolicy === "off_after_sign_out"
  if (done(d.signedOutAt)) return goesOff ? "shut_down" : null
  if (pool.signOutMinutes !== null && now - left >= delayMs(pool.signOutMinutes)) return "sign_out"
  return goesOff && now - left >= AT_ONCE_MS ? "look" : null
}
