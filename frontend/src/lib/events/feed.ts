// What Proxmox says of its recent tasks and cluster log, and the event each one
// becomes on the Events feed. Shared by GET /api/v1/events and by the relay to
// the event rules (lib/alerts/eventRelayScope), which reads an event back here
// instead of trusting the copy the browser sends.

import { pveFetch, type ProxmoxClientOptions } from "@/lib/proxmox/client"
import { formatTaskDuration } from "@/lib/tasks/archive"

export type ProxmoxTask = {
  upid: string
  node: string
  pid: number
  pstart: number
  starttime: number
  endtime?: number
  type: string
  id?: string
  user: string
  status?: string
}

export type ProxmoxClusterLog = {
  uid: number
  time: number
  msg: string
  node: string
  pri: number
  tag: string
  pid?: number
  user?: string
}

type FeedConnection = { id: string; name: string }

/** Most lines of the cluster log one read of the feed asks for. */
export const FEED_LOG_LIMIT = 200

function getTaskLevel(status?: string): "info" | "warning" | "error" {
  if (!status) return "info" // still running
  if (status === "OK") return "info"
  if (status.includes("WARNINGS")) return "warning"
  return "error"
}

function getLogLevel(pri: number): "info" | "warning" | "error" {
  // Syslog priority: 0=emerg, 1=alert, 2=crit, 3=err, 4=warning, 5=notice, 6=info, 7=debug
  if (pri <= 3) return "error"
  if (pri <= 4) return "warning"
  return "info"
}

/** The recent tasks of a connection: /cluster/tasks, or each node's list when it fails (standalone host). */
export async function readConnectionTasks(connection: ProxmoxClientOptions, name: string): Promise<ProxmoxTask[]> {
  try {
    const clusterTasks = await pveFetch<ProxmoxTask[]>(connection, "/cluster/tasks")
    return Array.isArray(clusterTasks) ? clusterTasks : []
  } catch {
    const tasks: ProxmoxTask[] = []
    try {
      const nodes = await pveFetch<{ node: string }[]>(connection, "/nodes")
      for (const nodeInfo of Array.isArray(nodes) ? nodes : []) {
        try {
          const nodeTasks = await pveFetch<ProxmoxTask[]>(connection, `/nodes/${encodeURIComponent(nodeInfo.node)}/tasks`)
          if (Array.isArray(nodeTasks)) tasks.push(...nodeTasks)
        } catch { /* a node that does not answer hides its own tasks only */ }
      }
    } catch (nodeErr) {
      console.error("nodes/tasks error:", name, nodeErr)
    }
    return tasks
  }
}

/** VMID to guest name, empty when the cluster does not answer. */
export async function readGuestNames(connection: ProxmoxClientOptions): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  try {
    const resources = await pveFetch<any[]>(connection, "/cluster/resources?type=vm")
    for (const r of Array.isArray(resources) ? resources : []) {
      if (r.vmid != null && r.name) names[String(r.vmid)] = r.name
    }
  } catch { /* the VMID is shown instead */ }
  return names
}

/** The last lines of the cluster log; none on a standalone host, which has no such log. */
export async function readClusterLogs(connection: ProxmoxClientOptions, limit: number): Promise<ProxmoxClusterLog[]> {
  try {
    const logs = await pveFetch<ProxmoxClusterLog[]>(connection, `/cluster/log?max=${Math.min(limit, FEED_LOG_LIMIT)}`)
    return Array.isArray(logs) ? logs : []
  } catch {
    return []
  }
}

export function taskFeedEvent(task: ProxmoxTask, conn: FeedConnection, guestNames: Record<string, string>) {
  const duration = task.endtime
    ? task.endtime - task.starttime
    : Math.floor(Date.now() / 1000) - task.starttime
  const vmName = task.id ? guestNames[task.id] || null : null

  return {
    id: task.upid,
    ts: new Date(task.starttime * 1000).toISOString(),
    endTs: task.endtime ? new Date(task.endtime * 1000).toISOString() : null,
    level: getTaskLevel(task.status),
    category: "task",
    type: task.type,
    typeLabel: task.type,
    entity: task.id || task.node,
    entityName: vmName,
    node: task.node,
    user: task.user,
    status: task.status || "running",
    duration: formatTaskDuration(duration),
    durationSec: duration,
    message: `${task.type}${task.id ? ` (${vmName || task.id})` : ""} - ${task.status || "running"}`,
    connectionId: conn.id,
    connectionName: conn.name,
    source: "proxmox-task",
  }
}

export function logFeedEvent(log: ProxmoxClusterLog, conn: FeedConnection) {
  return {
    id: `${conn.id}-log-${log.uid}`,
    ts: new Date(log.time * 1000).toISOString(),
    level: getLogLevel(log.pri),
    category: "log",
    type: log.tag,
    typeLabel: log.tag,
    entity: log.node,
    node: log.node,
    user: log.user || "system",
    status: null,
    message: log.msg,
    connectionId: conn.id,
    connectionName: conn.name,
    source: "proxmox-log",
  }
}
