// The Events page relays the feed it reads (GET /api/v1/events) to the
// orchestrator's event-rule engine (POST /api/v1/orchestrator/alerts/events).
// The body comes from the browser, so the server keeps only the events the
// caller could have read on that feed, with the same gates (roadmap#224):
// - the connections of the tenant (a vDC tenant: the clusters its vDCs sit on);
// - a vDC tenant: tasks on its vDC nodes AND on its pool's guests, no cluster
//   log (scopeConnectionTasks, the Events feed and the task archive's filter);
// - the caller's connection.view RBAC perimeter (node or guest grants);
// - its id tied to what was checked (a task's UPID names its node, a log id
//   its connection): the orchestrator skips an id it has already seen, for
//   every tenant, so a forged id must not reach outside the perimeter.
// Events outside that perimeter are dropped. Of the others only the id is kept:
// what the orchestrator receives, and may mail, is read back from Proxmox, as
// the feed reads it (lib/events/feed). An event Proxmox does not list is
// dropped too.

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { FEED_LOG_LIMIT, logFeedEvent, readClusterLogs, readConnectionTasks, readGuestNames, taskFeedEvent } from "@/lib/events/feed"
import { getCurrentRbacInfraScope, PERMISSIONS } from "@/lib/rbac"
import { filterCandidateConnections, isFlatRecordVisible, type RbacInfraScope } from "@/lib/rbac/infraScope"
import { getCurrentTenantId, getTenantConnectionIds } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { isFormerGuestTask, loadGuestEnds } from "@/lib/tasks/guestEnds"
import { extractTaskVmid } from "@/lib/tasks/scope"
import { scopeConnectionTasks } from "@/lib/tasks/scopeTasks"
import { hostNamesOfScope, redactHostNamesIn } from "@/lib/vdc/hostNames"
import type { VdcScope } from "@/lib/vdc/scope"

import { getVdcVmidsByConnection } from "./vdcVmids"

export interface RelayScope {
  connectionIds: Set<string>
  /** The vDC perimeter of an IaaS tenant, null otherwise. */
  vdcScope: VdcScope | null
  vdcVmids: Map<string, Set<string>> | null
  rbacScope: RbacInfraScope | null
  /** The host names the feed hides from a vDC tenant, null otherwise. */
  hostNames: string[] | null
}

type RelayedEvent = Record<string, unknown> & { id?: unknown; connectionId?: unknown; category?: unknown; node?: unknown; entity?: unknown }

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

/** Whether the caller could have read this event on GET /api/v1/events. */
export function isRelayedEventVisible(event: unknown, s: RelayScope): boolean {
  if (!event || typeof event !== "object" || Array.isArray(event)) return false
  const e = event as RelayedEvent
  const connId = text(e.connectionId)
  if (!connId || !s.connectionIds.has(connId)) return false
  if (filterCandidateConnections([{ id: connId }], s.rbacScope).length === 0) return false
  return isRecordVisible(e, connId, s)
}

/** The task or log line of one of the caller's connections, as the feed filters it. */
function isRecordVisible(e: RelayedEvent, connId: string, s: RelayScope): boolean {
  const node = text(e.node)
  const id = text(e.id) ?? ""
  const entity = text(e.entity)
  if (e.category === "task") {
    // The feed sets entity to the task's guest id, or to its node when the
    // task has none: only a guest id counts as one.
    const guest = entity !== undefined && entity !== node ? entity : undefined
    return !!node && isFeedUpid(id, node, guest) && isTaskVisible(connId, node, guest, s)
  }
  if (e.category === "log") {
    // "<connection>-log-<uid>", about its node. Cluster syslog lines carry
    // no guest: never in a vDC tenant's feed.
    return isFeedLogId(id, connId) && (entity === undefined || entity === node)
      && !s.vdcScope && isFlatRecordVisible(s.rbacScope, { connId, node })
  }
  return false
}

/**
 * The feed's task id is the task's UPID, "UPID:<node>:<pid>:<pstart>:<starttime>:<type>:<id>:<user>:":
 * its node and its id field must be the ones checked, alert visibility reads
 * the guest from that field.
 */
function isFeedUpid(id: string, node: string, guest: string | undefined): boolean {
  const parts = id.split(":")
  return parts.length === 9 && parts[0] === "UPID" && parts[1] === node && parts[8] === "" && parts[6].trim() === (guest ?? "")
}

function isFeedLogId(id: string, connId: string): boolean {
  const prefix = `${connId}-log-`
  return id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length))
}

function isTaskVisible(connId: string, node: string, guest: string | undefined, s: RelayScope): boolean {
  const task = { node, id: guest }
  // A vDC tenant's perimeter is its nodes and its pool's guests; a vDC
  // binding the lookups did not resolve leaves nothing visible.
  const vdc = s.vdcScope
  const allowedNodes = vdc ? vdc.nodesByConnection.get(connId) ?? new Set<string>() : undefined
  const allowedVmids = vdc ? s.vdcVmids?.get(connId) ?? new Set<string>() : undefined
  return scopeConnectionTasks([task], { connId, allowedNodes, allowedVmids, rbacScope: s.rbacScope }).length === 1
}

/** The caller's perimeter on the Events feed, resolved as GET /api/v1/events does. */
export async function resolveRelayScope(): Promise<RelayScope> {
  const tenantId = await getCurrentTenantId()
  const infra = await getTenantInfrastructureScope(tenantId)
  const vdcScope = maskingScope(infra)
  // The connections the feed reads: every one for the provider, an MSP's own
  // clusters, the clusters a vDC tenant's vDCs sit on.
  const own = infra.kind === "msp" ? infra.connectionIds : vdcScope?.connectionIds
  const [connectionIds, vdcVmids, rbacScope] = await Promise.all([
    own ? Promise.resolve(new Set(own)) : getTenantConnectionIds(),
    vdcScope ? getVdcVmidsByConnection(tenantId) : Promise.resolve(null),
    getCurrentRbacInfraScope(PERMISSIONS.CONNECTION_VIEW),
  ])
  return { connectionIds, vdcScope, vdcVmids, rbacScope, hostNames: hostNamesOfScope(infra) }
}

/** The fields of the orchestrator's ProxmoxEvent, strings only. */
const RELAY_FIELDS = [
  "id", "ts", "level", "category", "type", "typeLabel", "entity", "entityName",
  "node", "user", "status", "message", "connectionId", "connectionName",
] as const

type FeedEvent = ReturnType<typeof taskFeedEvent> | ReturnType<typeof logFeedEvent>

function relayCopy(event: FeedEvent, hostNames: string[] | null): Record<string, string> {
  const e: Record<string, unknown> = redactHostNamesIn(event, ["status", "message"], hostNames)
  const out: Record<string, string> = {}
  for (const k of RELAY_FIELDS) {
    const v = e[k]
    if (typeof v === "string") out[k] = v
  }
  return out
}

/** What the body asks for on one connection: "<id> <node>", a log uid being unique on its node only. */
type Asked = { task: Set<string>; log: Set<string> }

const askedKey = (e: { id?: unknown; node?: unknown }) => `${e.id} ${e.node}`

/** The asked events of one connection, as Proxmox lists them now. */
async function readBack(conn: { id: string; name: string; tenantId: string }, asked: Asked, scope: RelayScope): Promise<Record<string, string>[]> {
  const connection = await getConnectionById(conn.id, conn.tenantId)
  const [tasks, logs] = await Promise.all([
    asked.task.size > 0 ? readConnectionTasks(connection, conn.name) : [],
    asked.log.size > 0 ? readClusterLogs(connection, FEED_LOG_LIMIT) : [],
  ])
  const guestNames = tasks.length > 0 ? await readGuestNames(connection) : {}
  // As on the feed: not the tasks of a deleted guest whose VMID was given again.
  const ends = scope.vdcScope && tasks.length > 0 ? await loadGuestEnds(connection, conn.id) : null
  const current = ends ? tasks.filter(t => !isFormerGuestTask(ends, extractTaskVmid(t.id), t.starttime)) : tasks
  const taskEvents: FeedEvent[] = current.map(t => taskFeedEvent(t, conn, guestNames)).filter(e => asked.task.has(askedKey(e)))
  const logEvents: FeedEvent[] = logs.map(l => logFeedEvent(l, conn)).filter(e => asked.log.has(askedKey(e)))
  // Checked again on what Proxmox says, the body only chose the ids.
  return [...taskEvents, ...logEvents].filter(e => isRelayedEventVisible(e, scope)).map(e => relayCopy(e, scope.hostNames))
}

/** The events of `events` the caller could have read on the Events feed, as Proxmox lists them, for the orchestrator. */
export async function scopeRelayedEvents(events: unknown[]): Promise<Record<string, string>[]> {
  if (events.length === 0) return []
  const scope = await resolveRelayScope()

  const byConnection = new Map<string, Asked>()
  for (const event of events) {
    if (!isRelayedEventVisible(event, scope)) continue
    const e = event as { connectionId: string; category: "task" | "log"; id: string; node?: string }
    const asked = byConnection.get(e.connectionId) ?? { task: new Set<string>(), log: new Set<string>() }
    asked[e.category].add(askedKey(e))
    byConnection.set(e.connectionId, asked)
  }
  if (byConnection.size === 0) return []

  // The ids passed the caller's perimeter: a vDC tenant's clusters are the
  // provider's rows, which the tenant's own client does not see.
  const connections = await prisma.connection.findMany({
    where: { id: { in: [...byConnection.keys()] }, type: "pve" },
    select: { id: true, name: true, tenantId: true },
  })
  const relayed = await Promise.all(connections.map(conn =>
    readBack(conn, byConnection.get(conn.id)!, scope).catch(e => {
      console.error("[alerts/events] a connection could not be read back:", conn.name, e?.message)
      return []
    })))
  return relayed.flat()
}
