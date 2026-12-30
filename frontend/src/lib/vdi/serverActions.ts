/**
 * What an administrator does to a server of applications that is ready, or that was
 * until its VM went missing from the inventory (roadmap#285): take it away, or sign one
 * person out of it, read its programs, or give it the applications of the pool. The list
 * on the screen may be a minute old, so the server itself is asked, at the click.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

import { withPlaces } from "./appPlaces"
import { publishTo } from "./appPublish"
import { peopleSeenLately, storedInfo } from "./appsPool"
import { databaseNow } from "./databaseClock"
import { inAgentTurn, ownVm } from "./desktopVm"
import { unlessAborted } from "./infrastructure"
import { logVdiFailure } from "./log"
import { offersRdp, prepBlock } from "./rdpSteps"
import { guestOnPve } from "./reconcilerRuntime"
import { lockRow } from "./rowLock"
import { AGENT_SILENT, closeServerSession, publishApps, serverOccupied, warnServerSessions, type Pending, type ServerSession } from "./windowsGuest"

/**
 * For all of it: the wait for a turn, Proxmox and Windows. Under the 60 s of the
 * reverse proxy. A browser that leaves does not cut it short: a forced deletion
 * would take that for a server that does not answer.
 */
const LIMIT_MS = 30_000

type OfPool = Pick<VdiPool, "connectionId" | "tenantId">
type SessionKey = Pick<ServerSession, "id" | "sid">

const nameOf = (server: Pick<VdiDesktop, "id" | "vmid">) => `server ${server.id} (VMID ${server.vmid})`
const isSession = ({ id, sid }: SessionKey) => (s: ServerSession) => s.id === id && s.sid === sid

/**
 * The answer of `ask`. "off": Proxmox says so of this very VM. "gone": it says that there is
 * no such VM, asked of a server in error only. Null: nobody can say, which the log explains.
 */
async function askServer<T>(
  pool: OfPool,
  server: VdiDesktop,
  ask: (target: AgentTarget, signal: AbortSignal) => Promise<T>,
  signal = AbortSignal.timeout(LIMIT_MS),
): Promise<T | "off" | "gone" | null> {
  try {
    return await unlessAborted(runWithBackgroundTenant(pool.tenantId, async () => {
      const conn = await getConnectionById(pool.connectionId)
      if (server.state === "error" && (await guestOnPve(pool, server.vmid, server.node)) === null) return "gone" as const
      const vm = await ownVm(conn, pool.connectionId, server, signal)
      if (vm.own === false) return null
      if (vm.status === "stopped") return "off" as const
      return inAgentTurn(server.id, signal, () => ask({ conn, node: vm.node, vmid: server.vmid }, signal))
    }), signal)
  } catch (e: unknown) {
    logVdiFailure(`${nameOf(server)} does not answer`, e)
    return null
  }
}

/** "silent": nobody could tell. People who were seen are never that. */
async function whoIsOn(pool: OfPool, server: VdiDesktop): Promise<"people" | "nobody" | "silent"> {
  const seen = await askServer(pool, server, serverOccupied)
  if (seen === "off" || seen === "gone") return "nobody"
  if (seen?.status === "ok") return seen.occupied ? "people" : "nobody"
  if (seen?.detail) logVdiFailure(`nobody can tell who is on ${nameOf(server)}`, seen.detail)
  return "silent"
}

/**
 * Would the reconciler clone a server in place of a ready one that is destroyed? Not in
 * a pool that is paused or held (`provisionable`, `prepBlock`), nor in one that has more
 * servers than its number, those in error included (`scheduleClones`).
 */
export async function wouldBeReplaced(poolId: string): Promise<boolean> {
  const pool = await prisma.vdiPool.findUnique({ where: { id: poolId }, include: { desktops: true } })
  if (!pool?.enabled || !offersRdp(pool) || pool.lastError || prepBlock({ prepFailed: new Map() }, pool)) return false
  return pool.desktops.filter(d => d.state !== "deleting").length <= pool.maxSize
}

/**
 * Marks a server to be destroyed, a ready one or one that `wentMissing` (appsPool.ts): with nobody on
 * it, and in maintenance if it is ready. `force` is for one that cannot tell, never for
 * people who were seen, now or a moment ago; `forced` says that it was needed.
 * "changed": the row is no longer what was read (its maintenance ended, so people come
 * back, or its state is another one), and nothing was done.
 *
 * `updateId`: the update of the pool that replaces it. It must still run at the write, and
 * whoever has just been given a place there, whom Windows does not show yet, counts.
 */
export async function takeServerAway(pool: OfPool, server: VdiDesktop, force: boolean, updateId?: string): Promise<{ ok: true; forced: boolean } | { ok: false; code: string } | "changed"> {
  const ready = server.state === "ready"
  if (ready && !server.maintenanceAt) return { ok: false, code: "server_not_in_maintenance" }
  let on = await whoIsOn(pool, server)
  if (on === "silent") {
    // Read now: a look may have come during the question.
    const look = await prisma.vdiDesktop.findUnique({ where: { id: server.id }, select: { serverInfo: true, serverSeenAt: true } })
    if (look && peopleSeenLately(look)) on = "people"
  }
  if (on === "people") return { ok: false, code: "server_has_sessions" }
  const forced = on === "silent"
  if (forced && !force) return { ok: false, code: "server_silent" }
  const asRead = ready ? { state: "ready", maintenanceAt: { not: null } } : { state: "error", error: "vm_missing" }
  if (updateId !== undefined) return replaceServer(server, updateId)
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: server.id, ...asRead }, data: { state: "deleting" } })
  return count === 1 ? { ok: true, forced } : "changed"
}

const replaceServer = ({ id, poolId }: VdiDesktop, updateId: string) => withPlaces(poolId, async tx => {
  const coming = await tx.vdiServerAccount.count({ where: { desktopId: id, OR: [{ heldUntil: { gt: await databaseNow(tx) } }, { sessions: { some: { endedAt: null } } }] } })
  if (coming > 0) return { ok: false as const, code: "server_has_sessions" }
  // An administrator who cancels has their server back, or does it after this.
  await lockRow(tx, "vdi_pool_updates", updateId, "SHARE")
  if ((await tx.vdiPoolUpdate.count({ where: { id: updateId, state: "running" } })) === 0) return "changed" as const
  const { count } = await tx.vdiDesktop.updateMany({ where: { id, state: "ready", maintenanceAt: { not: null } }, data: { state: "deleting", updateId } })
  return count === 1 ? { ok: true as const, forced: false } : "changed" as const
})

/** Signs one person out. "gone": that session is over, or its number is somebody else's by now. */
export async function signOutOfServer(pool: OfPool, server: VdiDesktop, session: SessionKey): Promise<"closed" | "gone" | "silent" | "failed"> {
  const done = await askServer(pool, server, (target, signal) => closeServerSession(target, session, signal))
  if (done === "off" || done === "gone") return "gone"
  if (done === null) return "silent"
  if (done.ok === true) return done.closed ? "closed" : "gone"
  logVdiFailure(`session ${session.id} of ${nameOf(server)} not closed`, done.detail)
  return done.detail === AGENT_SILENT ? "silent" : "failed"
}

/** Shows a message to these people, on top of what they do. "failed" when it could not be shown to all of them that are still there. */
export async function warnServer(pool: OfPool, server: VdiDesktop, sessions: SessionKey[], said: { title: string; text: string }): Promise<"warned" | "failed"> {
  const done = await askServer(pool, server, (target, signal) => warnServerSessions(target, { sessions, ...said }, signal))
  // Off: nobody is on it any more.
  if (done === "off" || done === "gone") return "warned"
  if (done === null) return "failed"
  if (done.ok === true) return "warned"
  logVdiFailure(`people on ${nameOf(server)} not told of its maintenance`, done.detail)
  return "failed"
}

/** The account of a session as the last look gave it, null when it did not have it. */
export const accountOf = (server: Pick<VdiDesktop, "serverInfo">, session: SessionKey): string | null =>
  storedInfo(server)?.sessions.find(isSession(session))?.account ?? null

/**
 * Takes a session that was closed out of the last look: the next one would say it
 * a minute later. Written over what was read only: a newer look is worth more.
 */
export async function forgetServerSession(serverId: string, session: SessionKey): Promise<void> {
  const row = await prisma.vdiDesktop.findUnique({ where: { id: serverId }, select: { serverInfo: true, serverSeenAt: true } })
  const info = row && storedInfo(row)
  if (!info?.sessions.some(isSession(session))) return
  const sessions = info.sessions.filter(s => !isSession(session)(s))
  await prisma.vdiDesktop.updateMany({
    where: { id: serverId, serverSeenAt: row!.serverSeenAt, serverInfo: { equals: row!.serverInfo as Prisma.InputJsonValue } },
    data: { serverInfo: { ...info, sessions } as unknown as Prisma.InputJsonObject },
  })
}

/**
 * The answer of a ready server of the pool, the one seen last first. One that cannot
 * answer gives way to the next, all within one limit: one that hangs may take it whole,
 * since a server that hangs is soon no longer the one seen last.
 */
export async function askReadyServer<T extends { status: "ok" }>(
  pool: OfPool & Pick<VdiPool, "id">,
  ask: (target: AgentTarget, signal: AbortSignal) => Promise<T | Pending>,
): Promise<T | "no_ready_server" | "server_silent"> {
  const servers = await prisma.vdiDesktop.findMany({ where: { poolId: pool.id, state: "ready" }, orderBy: { serverSeenAt: { sort: "desc", nulls: "last" } } })
  if (servers.length === 0) return "no_ready_server"
  const signal = AbortSignal.timeout(LIMIT_MS)
  for (const server of servers) {
    if (signal.aborted) break
    const said = await askServer(pool, server, ask, signal)
    if (said === null || said === "off" || said === "gone") continue
    if (said.status === "ok") return said
    logVdiFailure(`${nameOf(server)} does not say which programs it has`, said.detail ?? AGENT_SILENT)
  }
  return "server_silent"
}

/** Every ready server whose role was in service at its last look. A failure of one is logged. */
async function publishOnServers(poolId: string): Promise<void> {
  const pool = await prisma.vdiPool.findFirst({ where: { id: poolId, deletingAt: null }, include: { desktops: { where: { state: "ready" } } } })
  if (!pool) return
  await Promise.all(pool.desktops.filter(d => storedInfo(d)?.roleInService).map(server =>
    askServer(pool, server, (target, signal) =>
      publishTo(pool, server, (apps, revision) => publishApps(target, { apps, revision }, signal)).catch(e => {
        // Past its time, askServer has said that the server does not answer.
        if (!signal.aborted) logVdiFailure(`applications of ${nameOf(server)} not published`, e)
      }))))
}

/** Gives the applications of the pool to its servers, after a change. Not waited for: the reconciler sees to those it does not reach. */
export function publishNow(poolId: string): void {
  void publishOnServers(poolId).catch(e => logVdiFailure(`applications of pool ${poolId} not published`, e))
}
