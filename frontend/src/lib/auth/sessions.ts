// Server-side session store over the `sessions` table.
//
// The cookie remains a NextAuth JWT carrying this row's id as `sid`. What the
// row adds is the ability to say "no" after the fact: revocation, an idle
// timeout, and an absolute cap that activity cannot renew.
//
// Deadlines are derived from the CURRENT configuration at evaluation time, not
// stored on the row, so raising or lowering a timeout applies to sessions that
// are already open.
import { nanoid } from "nanoid"

import { isSealedSecret } from "@/lib/crypto/keyring/format"
import { decryptSecret, encryptSecret } from "@/lib/crypto/secret"
import { prisma } from "@/lib/db/prisma"

import { withAccountLock } from "./accountLock"
import { isPastAbsoluteCap, sessionDurations, type SessionDurations } from "./durations"

/** A touch is at most one write per session per minute: this callback runs on every guarded request. */
export const TOUCH_THROTTLE_MS = 60_000

const USER_AGENT_MAX = 255

export interface SessionRow {
  id: string
  userId: string
  createdAt: Date
  lastSeenAt: Date
  revokedAt: Date | null
  ipAddress: string | null
  userAgent: string | null
}

/**
 * Every column of a session row EXCEPT `idToken`, which is a secret of several
 * KB with exactly one reader (sessionIdToken, at sign-out). Reading a row
 * without this select would put it on the request hot path and, worse, in the
 * JSON of the routes that list a user their own sessions.
 */
export const sessionRowSelect = {
  id: true,
  userId: true,
  createdAt: true,
  lastSeenAt: true,
  revokedAt: true,
  ipAddress: true,
  userAgent: true,
} as const

export type DeadReason = "missing" | "revoked" | "idle" | "absolute"
export type SessionVerdict = { alive: true } | { alive: false; reason: DeadReason }

export function evaluateSession(
  row: SessionRow | null | undefined,
  now: Date = new Date(),
  durations: SessionDurations = sessionDurations(),
): SessionVerdict {
  if (!row) return { alive: false, reason: "missing" }
  if (row.revokedAt) return { alive: false, reason: "revoked" }
  if (isPastAbsoluteCap(row.createdAt.getTime(), now.getTime(), durations)) {
    return { alive: false, reason: "absolute" }
  }
  if (now.getTime() - row.lastSeenAt.getTime() > durations.idleMs) {
    return { alive: false, reason: "idle" }
  }
  return { alive: true }
}

/** Prisma `where` fragment matching live rows. Mirrors evaluateSession. */
export function aliveWhere(
  now: Date = new Date(),
  durations: SessionDurations = sessionDurations(),
) {
  return {
    revokedAt: null,
    // gte, not gt: evaluateSession treats a row exactly at the cutoff as
    // still alive (it only kills a row once elapsed time is STRICTLY
    // greater than the duration), and isDeadPredicate below only kills a
    // row once elapsed time is strictly less than the cutoff (lt). gte is
    // the exact complement of that lt, so a row sits in exactly one of
    // aliveWhere/isDeadPredicate at every instant, never neither.
    lastSeenAt: { gte: new Date(now.getTime() - durations.idleMs) },
    createdAt: { gte: new Date(now.getTime() - durations.absoluteMs) },
  }
}

/** Prisma `where` fragment matching dead rows, for the purge. */
export function isDeadPredicate(
  now: Date = new Date(),
  durations: SessionDurations = sessionDurations(),
) {
  return {
    OR: [
      { revokedAt: { not: null } },
      { lastSeenAt: { lt: new Date(now.getTime() - durations.idleMs) } },
      { createdAt: { lt: new Date(now.getTime() - durations.absoluteMs) } },
    ],
  }
}

/** Whether the account still holds the credentials a local sign-in checked. */
export type CredentialsUnchanged = (current: string) => boolean

/**
 * What a local sign-in checked, kept in memory from the check to the opening
 * of its session. A function, so that the stored value it holds never shows in
 * a log or in anything serialized.
 */
export function credentialsUnchangedSince(checked: string): CredentialsUnchanged {
  return current => current === checked
}

/**
 * Throws, opening nothing, when `credentialsUnchanged` says no: the
 * password was changed or removed, or the account disabled, since the check.
 */
export async function createSession(args: {
  userId: string
  ipAddress?: string | null
  userAgent?: string | null
  /** OIDC only: the id_token to hand back as `id_token_hint` at sign-out. */
  idToken?: string | null
  /** Local sign-in only: compares with the credentials it checked. */
  credentialsUnchanged?: CredentialsUnchanged | null
}): Promise<string> {
  const id = nanoid(32)
  const now = new Date()

  const open = (db: Pick<typeof prisma, "session">) => db.session.create({
    data: {
      id,
      userId: args.userId,
      createdAt: now,
      lastSeenAt: now,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ? args.userAgent.slice(0, USER_AGENT_MAX) : null,
      // Sealed (roadmap#311): personal data (email, groups) a dump would show.
      idToken: args.idToken ? encryptSecret(args.idToken) : null,
    },
  })

  const { credentialsUnchanged } = args
  if (!credentialsUnchanged) {
    await open(prisma)
    return id
  }
  await withAccountLock(args.userId, async tx => {
    const user = await tx.user.findUnique({ where: { id: args.userId }, select: { password: true, enabled: true } })
    if (!user?.enabled || !user.password || !credentialsUnchanged(user.password)) {
      throw new Error("the credentials of the account changed during the sign-in")
    }
    await open(tx)
  })

  return id
}

/**
 * Refresh lastSeenAt, at most once per TOUCH_THROTTLE_MS per session.
 *
 * `known` lets the caller pass the row it has already read (the jwt callback
 * always has it) so the throttle costs no extra query. The update is scoped to
 * a live row so a touch racing a revoke cannot resurrect the session.
 */
export async function touchSession(
  sid: string,
  now: Date = new Date(),
  known?: SessionRow | null,
): Promise<void> {
  if (known && now.getTime() - known.lastSeenAt.getTime() <= TOUCH_THROTTLE_MS) return

  await prisma.session.updateMany({
    where: { id: sid, revokedAt: null },
    data: { lastSeenAt: now },
  })
}

export async function listSessions(userId: string): Promise<SessionRow[]> {
  return prisma.session.findMany({
    where: { userId, ...aliveWhere() },
    select: sessionRowSelect,
    orderBy: { lastSeenAt: "desc" },
  }) as unknown as Promise<SessionRow[]>
}

/**
 * The id_token of an OIDC session, for the end-session hint. Scoped to a live
 * row: a revoked or expired session has nothing left to log out of, and the
 * caller falls back to the plain local sign-out.
 */
export async function sessionIdToken(sid: string): Promise<string | null> {
  const row = await prisma.session.findFirst({
    where: { id: sid, ...aliveWhere() },
    select: { idToken: true },
  })
  return openIdToken(row?.idToken ?? null)
}

/** The stored id_token in clear: sealed since roadmap#311, in clear before. */
function openIdToken(stored: string | null): string | null {
  if (!stored || !isSealedSecret(stored)) return stored
  try {
    return decryptSecret(stored)
  } catch {
    // No key opens it: the sign-out goes on without a hint, as with none.
    return null
  }
}

export async function countActiveSessions(userId: string): Promise<number> {
  return prisma.session.count({ where: { userId, ...aliveWhere() } })
}

/** Scoped to the owner: another user's sid must be indistinguishable from a missing one. */
export async function revokeSession(sid: string, userId: string): Promise<boolean> {
  const res = await prisma.session.updateMany({
    where: { id: sid, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  })
  return res.count > 0
}

export async function revokeAllSessions(
  userId: string,
  exceptSid?: string | null,
): Promise<number> {
  const res = await prisma.session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(exceptSid ? { id: { not: exceptSid } } : {}),
    },
    data: { revokedAt: new Date() },
  })
  // Whoever is signed out everywhere loses its personal kubectl accesses too.
  await kubectlAccess(h => h.userLocked(userId, 'sessions revoked'))
  return res.count
}

/** The personal kubectl accesses follow a revocation; never a reason to fail it. */
async function kubectlAccess(fn: (h: typeof import('@/lib/k8s/userAccess/hooks')) => Promise<unknown>): Promise<void> {
  try {
    await fn(await import('@/lib/k8s/userAccess/hooks'))
  } catch (e) {
    console.error('[k8s-user-access] revocation after a session revoke failed:', e instanceof Error ? e.message : 'unknown error')
  }
}

/**
 * Installation-wide revoke: every live session of every user, the caller's
 * own included. Total by design — this backs the admin "everyone out"
 * button, and the UI's next act is to send the caller to /login through the
 * same deterministic redirect as every other self-revocation flow.
 */
export async function revokeEverySession(): Promise<number> {
  const res = await prisma.session.updateMany({
    where: { revokedAt: null },
    data: { revokedAt: new Date() },
  })
  await kubectlAccess(h => h.everyoneOut())
  return res.count
}

export async function purgeDeadSessions(now: Date = new Date()): Promise<number> {
  const res = await prisma.session.deleteMany({ where: isDeadPredicate(now) })
  return res.count
}
