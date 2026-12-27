/**
 * What an administrator does to a server of applications that is ready
 * (roadmap#285): take it away, or sign one person out of it. The list on the
 * screen may be a minute old, so the server itself is asked, at the click.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

import { storedInfo } from "./appsPool"
import { inAgentTurn, ownVm } from "./desktopVm"
import { unlessAborted } from "./infrastructure"
import { logVdiFailure } from "./log"
import { AGENT_SILENT, closeServerSession, readServer, type ServerSession } from "./windowsGuest"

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

/** The answer of `ask`. "off": Proxmox says so of this very VM. Null: nobody can say, which the log explains. */
async function askServer<T>(pool: OfPool, server: VdiDesktop, ask: (target: AgentTarget, signal: AbortSignal) => Promise<T>): Promise<T | "off" | null> {
  const signal = AbortSignal.timeout(LIMIT_MS)
  try {
    return await unlessAborted(runWithBackgroundTenant(pool.tenantId, async () => {
      const conn = await getConnectionById(pool.connectionId)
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

async function whoIsOn(pool: OfPool, server: VdiDesktop): Promise<"people" | "nobody" | "silent"> {
  const seen = await askServer(pool, server, (target, signal) => readServer(target, { licenseServer: server.licenseServer }, signal))
  if (seen === "off") return "nobody"
  if (seen?.status === "ok") return seen.info.sessions.length > 0 ? "people" : "nobody"
  if (seen?.detail) logVdiFailure(`${nameOf(server)} not read`, seen.detail)
  return "silent"
}

/**
 * Marks a ready server to be destroyed: in maintenance only, and with nobody on
 * it. `force` is for one that does not answer, never for people who were seen;
 * `forced` says that it was needed. `taken` is false when the server is no longer
 * ready: the rules of the other states are then for the caller.
 */
export async function takeServerAway(pool: OfPool, server: VdiDesktop, force: boolean): Promise<{ ok: true; taken: boolean; forced: boolean } | { ok: false; code: string }> {
  const outOfMaintenance = { ok: false as const, code: "server_not_in_maintenance" }
  if (!server.maintenanceAt) return outOfMaintenance
  const on = await whoIsOn(pool, server)
  if (on === "people") return { ok: false, code: "server_has_sessions" }
  const forced = on === "silent"
  if (forced && !force) return { ok: false, code: "server_silent" }
  // The maintenance may have ended while the server was read: people come back.
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: server.id, state: "ready", maintenanceAt: { not: null } }, data: { state: "deleting" } })
  if (count === 0 && (await prisma.vdiDesktop.count({ where: { id: server.id, state: "ready" } })) > 0) return outOfMaintenance
  return { ok: true, taken: count === 1, forced }
}

/** Signs one person out. "gone": that session is over, or its number is somebody else's by now. */
export async function signOutOfServer(pool: OfPool, server: VdiDesktop, session: SessionKey): Promise<"closed" | "gone" | "silent" | "failed"> {
  const done = await askServer(pool, server, (target, signal) => closeServerSession(target, session, signal))
  if (done === "off") return "gone"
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
