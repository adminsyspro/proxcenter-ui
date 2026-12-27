/**
 * What an administrator does to a server of applications that is ready, or that was
 * until its VM went missing from the inventory (roadmap#285): take it away, or sign one
 * person out of it. The list on the screen may be a minute old, so the server itself is
 * asked, at the click.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

import { isApps, peopleSeenLately, storedInfo } from "./appsPool"
import { inAgentTurn, ownVm } from "./desktopVm"
import { unlessAborted } from "./infrastructure"
import { logVdiFailure } from "./log"
import { offersRdp, prepBlock } from "./rdpSteps"
import { guestOnPve } from "./reconcilerRuntime"
import { AGENT_SILENT, closeServerSession, serverOccupied, type ServerSession } from "./windowsGuest"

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
 * A server that was ready, and whose VM the inventory no longer shows under its name. It
 * may be running with people on it all the same: Proxmox lists the VMs without a name
 * while its statistics hang, and anybody can rename one.
 */
export const wentMissing = (pool: Pick<VdiPool, "type">, d: Pick<VdiDesktop, "state" | "error" | "rdpCertFingerprint">) =>
  isApps(pool) && d.state === "error" && d.error === "vm_missing" && d.rdpCertFingerprint !== null

/**
 * The answer of `ask`. "off": Proxmox says so of this very VM. "gone": it says that there is
 * no such VM, asked of a server in error only. Null: nobody can say, which the log explains.
 */
async function askServer<T>(pool: OfPool, server: VdiDesktop, ask: (target: AgentTarget, signal: AbortSignal) => Promise<T>): Promise<T | "off" | "gone" | null> {
  const signal = AbortSignal.timeout(LIMIT_MS)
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
 * Marks a server to be destroyed, a ready one or one that `wentMissing`: with nobody on
 * it, and in maintenance if it is ready. `force` is for one that cannot tell, never for
 * people who were seen, now or a moment ago; `forced` says that it was needed.
 * "changed": the row is no longer what was read (its maintenance ended, so people come
 * back, or its state is another one), and nothing was done.
 */
export async function takeServerAway(pool: OfPool, server: VdiDesktop, force: boolean): Promise<{ ok: true; forced: boolean } | { ok: false; code: string } | "changed"> {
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
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: server.id, ...asRead }, data: { state: "deleting" } })
  return count === 1 ? { ok: true, forced } : "changed"
}

/** Signs one person out. "gone": that session is over, or its number is somebody else's by now. */
export async function signOutOfServer(pool: OfPool, server: VdiDesktop, session: SessionKey): Promise<"closed" | "gone" | "silent" | "failed"> {
  const done = await askServer(pool, server, (target, signal) => closeServerSession(target, session, signal))
  if (done === "off" || done === "gone") return "gone"
  if (done === null) return "silent"
  if (done.ok === true) return done.closed ? "closed" : "gone"
  logVdiFailure(`session ${session.id} of ${nameOf(server)} not closed`, done.detail)
  return done.detail === AGENT_SILENT ? "silent" : "failed"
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
