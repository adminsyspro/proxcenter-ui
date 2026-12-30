/**
 * Shared inventory poller — polls PVE /cluster/resources periodically,
 * detects changes (VM status, CPU, RAM, node status) and notifies
 * all connected SSE clients via a subscriber model.
 *
 * Only ONE poller runs per PVE connection, shared across all SSE clients.
 * Automatically starts on first subscriber and stops when no subscribers remain.
 */

import { prisma } from "@/lib/db/prisma"
import { audit } from "@/lib/audit"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { getSetting } from "@/lib/db/settings"
import { discoverNodeIps } from "@/lib/proxmox/discoverNodeIps"
import { getFailureCount, getNodeIps } from "@/lib/cache/nodeIpCache"
import { reconcileCachedGuests } from "@/lib/cache/inventoryCache"
import { nicsHeld, nicsSettled } from "@/lib/vdc/nicHold"

// ---------- Types ----------

/**
 * `tags` travels in its raw PVE form (a `;` separated string) on every vm:*
 * event: the RBAC delta gate needs it to match tag-scoped grants, and
 * normalizeGuestTags in the RBAC layer owns the parsing (issue #633).
 */
export type InventoryEvent =
  // `lock`: null when the guest holds none (Proxmox then omits the field), so
  // the tree can clear a backup or snapshot lock without a full reload (#125).
  | { event: 'vm:update'; connId: string; vmid: string | number; node: string; type: string; status: string; cpu?: number; mem?: number; maxmem?: number; disk?: number; maxdisk?: number; uptime?: number; name?: string; pool?: string; tags?: string; lock?: string | null }
  | { event: 'node:update'; connId: string; node: string; status: string; cpu?: number; mem?: number; maxmem?: number }
  | { event: 'vm:added'; connId: string; vmid: string | number; node: string; type: string; status: string; name?: string; cpu?: number; mem?: number; maxmem?: number; template?: number; pool?: string; tags?: string }
  | { event: 'vm:removed'; connId: string; vmid: string | number; node: string; type: string; pool?: string; tags?: string }

export type Subscriber = (events: InventoryEvent[]) => void

// ---------- State ----------

type ResourceSnapshot = {
  id: string // "qemu/100" or "node/pve1"
  status: string
  cpu?: number
  mem?: number
  maxmem?: number
  disk?: number
  maxdisk?: number
  uptime?: number
  name?: string
  node?: string
  type?: string
  vmid?: string | number
  template?: number
  pool?: string
  tags?: string
  lock?: string
}

type ConnectionPoller = {
  interval: ReturnType<typeof setInterval>
  prevState: Map<string, ResourceSnapshot>
  /** True once the first poll has fully populated prevState. Until then we
   *  must NOT emit add/update/remove events — every VM looks "new" because
   *  prevState is empty, but they're not. */
  firstPollComplete: boolean
}

const pollers = new Map<string, ConnectionPoller>()
const subscribers = new Set<Subscriber>()
let masterInterval: ReturnType<typeof setInterval> | null = null

// One cycle at a time (#126): overlapping cycles doubled the /cluster/resources
// load, and the older one could finish last and write a stale prevState back.
let cycle: Promise<void> | null = null
let followUpRequested = false

const POLL_INTERVAL_MS = 15_000 // 15 seconds
const IP_REFRESH_INTERVAL = 20 // every 20 poll cycles = 5 minutes (at 15s/cycle)
let ipRefreshCounter = IP_REFRESH_INTERVAL - 1 // trigger on first cycle

// ---------- Diff logic ----------

function hasChanged(prev: ResourceSnapshot, curr: ResourceSnapshot): boolean {
  // Note: node change is handled separately as a relocation (remove+add)
  // because the frontend vm:update handler updates VMs in place and never
  // moves them between nodes — a node change must restructure the tree.
  return (
    prev.status !== curr.status ||
    prev.cpu !== curr.cpu ||
    prev.mem !== curr.mem ||
    prev.maxmem !== curr.maxmem ||
    prev.name !== curr.name ||
    prev.lock !== curr.lock
  )
}

// ---------- Poll one connection ----------

async function pollConnection(connId: string, connConfig: any): Promise<InventoryEvent[]> {
  const events: InventoryEvent[] = []

  try {
    // Left on the client default so PVE_TIMEOUT_MS governs the poller too.
    // A caller signal could only shorten it, never lengthen it.
    const resources = await pveFetch<any[]>(connConfig, '/cluster/resources')

    if (!resources || !Array.isArray(resources)) return events

    let poller = pollers.get(connId)
    if (!poller) {
      poller = { interval: null as any, prevState: new Map(), firstPollComplete: false }
      pollers.set(connId, poller)
    }

    const currentIds = new Set<string>()
    // Snapshot at loop entry — used to gate event emission so the first poll
    // (or any poll where prevState is still empty) doesn't fire spurious
    // vm:added for every VM. Reading prevState.size during the loop is wrong:
    // it grows as we set entries, making every VM after the first look "new".
    const isFirstPoll = !poller.firstPollComplete

    for (const r of resources) {
      if (!r?.type) continue

      if (r.type === 'qemu' || r.type === 'lxc') {
        const id = `${r.type}/${r.vmid}`
        currentIds.add(id)

        const curr: ResourceSnapshot = {
          id,
          status: r.status || 'unknown',
          cpu: r.cpu,
          mem: r.mem,
          maxmem: r.maxmem,
          disk: r.disk,
          maxdisk: r.maxdisk,
          uptime: r.uptime,
          name: r.name,
          node: r.node,
          type: r.type,
          vmid: r.vmid,
          template: r.template,
          pool: r.pool,
          tags: r.tags,
          lock: r.lock,
        }

        const prev = poller.prevState.get(id)
        if (!prev) {
          // Genuinely new VM — only emit on subsequent polls. On the first
          // poll every VM has no prev, but that's the bootstrap, not new VMs.
          if (!isFirstPoll) {
            events.push({
              event: 'vm:added',
              connId,
              vmid: r.vmid,
              node: r.node,
              type: r.type,
              status: r.status || 'unknown',
              name: r.name,
              cpu: r.cpu,
              mem: r.mem,
              maxmem: r.maxmem,
              template: r.template,
              pool: r.pool,
              tags: r.tags,
            })
          }
        } else if (prev.node !== curr.node) {
          // VM relocated between nodes (HA failover, manual migration via
          // another window, ha-manager service recovery). The frontend
          // vm:update handler doesn't move VMs across nodes — emit a
          // remove+add pair so the tree restructures correctly.
          events.push({
            event: 'vm:removed',
            connId,
            vmid: r.vmid,
            node: prev.node!,
            type: r.type,
            pool: prev.pool,
            tags: prev.tags,
          })
          events.push({
            event: 'vm:added',
            connId,
            vmid: r.vmid,
            node: r.node,
            type: r.type,
            status: r.status || 'unknown',
            name: r.name,
            cpu: r.cpu,
            mem: r.mem,
            maxmem: r.maxmem,
            template: r.template,
            pool: r.pool,
            tags: r.tags,
          })
        } else if (hasChanged(prev, curr)) {
          events.push({
            event: 'vm:update',
            connId,
            vmid: r.vmid,
            node: r.node,
            type: r.type,
            status: r.status || 'unknown',
            cpu: r.cpu,
            mem: r.mem,
            maxmem: r.maxmem,
            disk: r.disk,
            maxdisk: r.maxdisk,
            uptime: r.uptime,
            name: r.name,
            pool: r.pool,
            tags: r.tags,
            lock: r.lock ?? null,
          })
        }

        poller.prevState.set(id, curr)
      } else if (r.type === 'node') {
        const id = `node/${r.node}`
        currentIds.add(id)

        const curr: ResourceSnapshot = {
          id,
          status: r.status || 'unknown',
          cpu: r.cpu,
          mem: r.mem,
          maxmem: r.maxmem,
          node: r.node,
          type: 'node',
        }

        const prev = poller.prevState.get(id)
        if (prev && hasChanged(prev, curr)) {
          events.push({
            event: 'node:update',
            connId,
            node: r.node,
            status: r.status || 'unknown',
            cpu: r.cpu,
            mem: r.mem,
            maxmem: r.maxmem,
          })
        }

        poller.prevState.set(id, curr)
      }
    }

    // Detect removed VMs — same first-poll guard: bootstrap polls must not
    // emit vm:removed (prevState was empty at entry, nothing to remove).
    if (!isFirstPoll) {
      for (const [id, snap] of poller.prevState) {
        if (!currentIds.has(id) && (snap.type === 'qemu' || snap.type === 'lxc')) {
          events.push({
            event: 'vm:removed',
            connId,
            vmid: snap.vmid!,
            node: snap.node!,
            type: snap.type,
            pool: snap.pool,
            tags: snap.tags,
          })
          poller.prevState.delete(id)
        }
      }
    }

    // roadmap#192: the events above reach the trees open right now, the cached
    // inventory is what a reload reads. Align it on this same read, the
    // bootstrap poll included: no extra Proxmox call.
    reconcileCachedGuests(connId, resources)

    // Mark this poller as bootstrapped so subsequent polls emit real diffs.
    poller.firstPollComplete = true
  } catch (e: any) {
    // Connection error — don't crash, just skip this poll cycle. Leave
    // firstPollComplete as-is: a partial/failed bootstrap shouldn't pretend
    // to be done, otherwise the next successful poll would emit vm:added
    // for every VM.
    console.error(`[inventory-poller] Error polling ${connId}:`, e?.message)
  }

  return events
}

// ---------- Master poll cycle ----------

function runCycles(): Promise<void> {
  cycle = pollUntilSettled().finally(() => { cycle = null })
  return cycle
}

/**
 * One cycle, then another while a trigger asked for one during it: that cycle
 * may have read Proxmox before the action the trigger follows. Any number of
 * triggers during a cycle yields a single follow-up.
 */
async function pollUntilSettled(): Promise<void> {
  followUpRequested = false
  await pollAll()
  if (followUpRequested) return pollUntilSettled()
}

/** The interval tick: skipped while a cycle runs, which is already fresh. */
function pollIfIdle() {
  if (cycle === null) void runCycles()
}

async function pollAll() {
  if (subscribers.size === 0) return

  try {
    // Select tenantId so connection loads pass the row's owner tenant: this
    // poller runs without a session and must reach MSP-owned connections too.
    const connections = await prisma.connection.findMany({
      where: { type: 'pve' },
      select: { id: true, name: true, tenantId: true },
    })

    const allEvents: InventoryEvent[] = []

    // Poll all connections in parallel
    const results = await Promise.allSettled(
      connections.map(async (conn) => {
        const connConfig = await getConnectionById(conn.id, conn.tenantId)
        return pollConnection(conn.id, connConfig)
      })
    )

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.length > 0) {
        allEvents.push(...result.value)
      }
    }

    // Notify all subscribers
    if (allEvents.length > 0) {
      for (const sub of subscribers) {
        try {
          sub(allEvents)
        } catch {
          // Subscriber error — will be cleaned up on unsubscribe
        }
      }

      // Auto-HA: enable HA on newly added VMs if Auto-HA is enabled
      handleAutoHaEvents(allEvents).catch(() => {}) // fire-and-forget: errors are logged inside
    }

    // Periodic node IP refresh for failover (every 5 minutes)
    // Only for connections that have had failures or active failover —
    // healthy connections don't need periodic re-discovery.
    ipRefreshCounter++
    if (ipRefreshCounter >= IP_REFRESH_INTERVAL) {
      ipRefreshCounter = 0
      const connectionsNeedingDiscovery = connections.filter(
        conn => getFailureCount(conn.id) > 0 || getNodeIps(conn.id) === null
      )
      if (connectionsNeedingDiscovery.length > 0) {
        Promise.allSettled(
          connectionsNeedingDiscovery.map(async (conn) => {
            const connConfig = await getConnectionById(conn.id, conn.tenantId)
            if (connConfig.baseUrl && connConfig.apiToken) {
              await discoverNodeIps(connConfig, conn.id)
            }
          })
        ).catch(() => {})
      }
    }
  } catch (e: any) {
    console.error('[inventory-poller] Master poll error:', e?.message)
  }
}

// ---------- Auto-HA Handler ----------

// The tag the orchestrator writes into every replica config it transfers.
const REPLICA_TAG = 'proxcenter-replica'

// A DR replica reaches its target cluster as a brand new guest, so Auto-HA saw
// one every time a replication job seeded a VM and handed it to the CRM with
// state "started". That overrides the onboot: 0 the replica config carries on
// purpose, and it also undoes every `qm stop` a test failover cleanup issues:
// the replica comes back up and writes to the image the next incremental sync
// imports into, which silently tears it. A replica is only ever started by a
// failover, never by us.
function isReplica(e: InventoryEvent & { tags?: string }): boolean {
  return (e.tags || '').split(';').some(tag => tag.trim() === REPLICA_TAG)
}

/** Never rejects: `enrol` reports its own failures. */
async function enrolOnceSettled<T extends { vmid: string | number }>(connId: string, vm: T, enrol: (vm: T) => Promise<void>): Promise<void> {
  await nicsSettled(connId, vm.vmid)
  await enrol(vm)
}

async function handleAutoHaEvents(events: InventoryEvent[]) {
  // Relocations emit a remove+add pair in the same batch (see pollConnection).
  // Skip Auto-HA for those: the VM is already an HA resource, just moved.
  // Without this guard the POST /cluster/ha/resources fails with "already
  // defined" on every failover/migration cycle.
  const relocatedKeys = new Set<string>()
  for (const ev of events) {
    if (ev.event === 'vm:removed') {
      relocatedKeys.add(`${ev.connId}:${ev.type}/${ev.vmid}`)
    }
  }

  const addedVms = events.filter(
    (e): e is Extract<InventoryEvent, { event: 'vm:added' }> =>
      e.event === 'vm:added' &&
      (e as any).template !== 1 &&
      !isReplica(e) &&
      !relocatedKeys.has(`${e.connId}:${e.type}/${e.vmid}`)
  )

  if (addedVms.length === 0) return

  // Group by connId
  const byConn = new Map<string, typeof addedVms>()
  for (const e of addedVms) {
    const list = byConn.get(e.connId) || []
    list.push(e)
    byConn.set(e.connId, list)
  }

  for (const [connId, vms] of byConn) {
    try {
      const settings = await getSetting<any>(`auto_ha:${connId}`)
      if (!settings?.enabled) continue

      // Background context: resolve with the row's owner tenant (MSP-owned
      // connections included).
      const row = await prisma.connection.findUnique({
        where: { id: connId },
        select: { tenantId: true },
      })
      const conn = await getConnectionById(connId, row?.tenantId)

      const enrol = async (vm: (typeof vms)[number]) => {
        const sid = `${vm.type === 'lxc' ? 'ct' : 'vm'}:${vm.vmid}`
        try {
          if (nicsHeld(connId, vm.vmid)) throw new Error('its network interfaces are not limited to its vDC')
          const params = new URLSearchParams()
          params.append("sid", sid)
          params.append("state", settings.state || "started")
          if (settings.group) params.append("group", settings.group)
          if (settings.max_restart !== undefined) params.append("max_restart", String(settings.max_restart))
          if (settings.max_relocate !== undefined) params.append("max_relocate", String(settings.max_relocate))
          if (settings.comment) params.append("comment", settings.comment || "Auto-HA")

          await pveFetch<any>(conn, "/cluster/ha/resources", {
            method: "POST",
            body: params.toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          })

          console.log(`[auto-ha] Enabled HA on ${sid} (${vm.name || 'unnamed'}) in ${connId}`)
          await auditAutoHa(connId, row?.tenantId, sid, vm.name, settings)
        } catch (e: any) {
          console.error(`[auto-ha] Failed to enable HA on ${sid}:`, e?.message)
          await auditAutoHa(connId, row?.tenantId, sid, vm.name, settings, e?.message)
        }
      }

      for (const vm of vms) {
        // HA starts the guest: not before the NICs of a tenant's clone or
        // restore are back inside its vDC, which may take hours.
        if (nicsHeld(connId, vm.vmid)) void enrolOnceSettled(connId, vm, enrol)
        else await enrol(vm)
      }
    } catch (e: any) {
      console.error(`[auto-ha] Error processing connId ${connId}:`, e?.message)
    }
  }
}

/**
 * Journal one auto-HA enrolment (issue #1105). No request runs here, so
 * audit() finds neither session nor headers and the actor is named
 * explicitly; the row goes to the connection's tenant. Best-effort: a lost
 * row is logged, the enrolment loop carries on.
 */
async function auditAutoHa(
  connectionId: string,
  tenantId: string | undefined,
  sid: string,
  name: string | undefined,
  settings: Record<string, unknown>,
  errorMessage?: string,
): Promise<void> {
  try {
    await audit({
      category: "ha",
      action: "create",
      resourceType: "ha_resource",
      resourceId: sid,
      resourceName: name,
      userEmail: "system:auto-ha",
      tenantId,
      status: errorMessage ? "failure" : "success",
      errorMessage,
      details: {
        connectionId,
        reason: "auto_ha",
        state: settings.state || "started",
        group: settings.group || undefined,
      },
    })
  } catch (e: any) {
    console.error(`[auto-ha] Failed to audit HA enrolment of ${sid}:`, e?.message)
  }
}

// ---------- Public API ----------

export function subscribe(fn: Subscriber): () => void {
  subscribers.add(fn)

  // Start master poller if this is the first subscriber
  if (!masterInterval && subscribers.size === 1) {
    console.log('[inventory-poller] Starting (first subscriber)')
    // Poll immediately on first subscribe, then every POLL_INTERVAL_MS
    pollIfIdle()
    masterInterval = setInterval(pollIfIdle, POLL_INTERVAL_MS)
  }

  // Return unsubscribe function
  return () => {
    subscribers.delete(fn)

    // Stop master poller if no subscribers remain
    if (subscribers.size === 0 && masterInterval) {
      console.log('[inventory-poller] Stopping (no subscribers)')
      clearInterval(masterInterval)
      masterInterval = null
      // Keep poller state for quick restart
    }
  }
}

/** Force an immediate poll cycle (e.g., after a user action) */
export function triggerPoll() {
  if (cycle === null) void runCycles()
  else followUpRequested = true
}
