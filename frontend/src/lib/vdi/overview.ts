// Overview of the VDI of a tenant (roadmap#285): what an admin wants at a
// glance. Counts are the caller tenant's only; the portals are the provider's.
import { prisma } from "@/lib/db/prisma"

import { APPS_LIMITS, isApps, seenSessions, storedInfo } from "./appsPool"
import { domainState, type DomainTroubleCode } from "./domainState"
import { licenceViewFor, type VdiLicenceNow } from "./licence"
import { offersRdp } from "./rdpSteps"
import type { ReconcilerGuest } from "./reconciler"
import { SESSION_ROW_INCLUDE, toSessionRows } from "./sessionRows"
import { isStuck } from "./stuck"
import { preparedNames, vmKey } from "./templateNames"

/** A portal that polled within this window is online (same rule as the broker's "listener active"). */
export const PORTAL_ONLINE_MS = 90_000
const RECENT_SESSIONS = 10
const HOUR_MS = 3_600_000
const STATES = ["provisioning", "ready", "assigned", "in_use", "deleting", "error"] as const

// Live desktops plus those in error: both hold a slot of the maximum in the reconciler; `deleting` ones do not.
const SLOT_STATES: string[] = ["provisioning", "ready", "assigned", "in_use", "error"]

export type VdiOverviewAlert = {
  kind: "pool_full" | "desktop_error" | "pool_error" | "computers_stuck" | "portal_never_seen" | "domain_unreachable" | "domain_certificate" | "domain_refused" | "domain_locked" | "server_trial_ending" | "licence_over" | "licence_ended"
  poolId?: string
  desktopId?: string
  portalId?: string
  domainId?: string
  name: string
  code?: string
  count?: number
}

const DOMAIN_ALERTS = {
  ad_unreachable: "domain_unreachable", ad_certificate: "domain_certificate", ad_bind_refused: "domain_refused", ad_account_locked: "domain_locked",
} as const satisfies Record<DomainTroubleCode, VdiOverviewAlert["kind"]>

/** Most sessions open at once in [from, to): those open at `from` plus every start, ends processed before starts at the same instant. */
function peakConcurrent(sessions: { startedAt: Date; endedAt: Date | null }[], from: number, to: number, nowMs: number): number {
  const events: [number, number][] = []
  let open = 0
  for (const s of sessions) {
    const start = s.startedAt.getTime()
    const end = s.endedAt ? s.endedAt.getTime() : nowMs
    if (start >= to || end <= from) continue
    if (start <= from) open++
    else events.push([start, 1])
    if (end < to) events.push([end, -1])
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let peak = open
  for (const [, d] of events) { open += d; if (open > peak) peak = open }
  return peak
}

export async function buildVdiOverview(
  user: { tenantId: string; provider: boolean },
  guestsOf: (connectionId: string) => Promise<Map<number, ReconcilerGuest> | null>,
  capacitiesOf: (connectionId: string) => Promise<Map<string, { cpu: number | null; mem: number | null }> | null> = async () => null,
  licenceOf: () => Promise<VdiLicenceNow | null> = async () => null,
) {
  const nowMs = Date.now()
  const curveStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS - 23 * HOUR_MS
  const [pools, vdiUsers, openSessions, sessionRows, portals, windowSessions, domains, prepared, connected, held] = await Promise.all([
    prisma.vdiPool.findMany({ where: { tenantId: user.tenantId }, include: { desktops: { select: { id: true, vmid: true, name: true, state: true, error: true, maintenanceAt: true, serverInfo: true } }, vdc: { select: { name: true } } }, orderBy: { name: "asc" } }),
    prisma.vdiUser.count({ where: { tenantId: user.tenantId } }),
    prisma.vdiSession.count({ where: { endedAt: null, desktop: { pool: { tenantId: user.tenantId } } } }),
    prisma.vdiSession.findMany({ where: { desktop: { pool: { tenantId: user.tenantId } } }, include: SESSION_ROW_INCLUDE, orderBy: { startedAt: "desc" }, take: RECENT_SESSIONS }),
    user.provider ? prisma.vdiPortal.findMany({ select: { id: true, name: true, lastSeenAt: true }, orderBy: { name: "asc" } }) : Promise.resolve(null),
    // Bounded: sessions still open or ended inside the curve window.
    prisma.vdiSession.findMany({
      where: { desktop: { pool: { tenantId: user.tenantId } }, startedAt: { lt: new Date(curveStart + 24 * HOUR_MS) }, OR: [{ endedAt: null }, { endedAt: { gte: new Date(curveStart) } }] },
      select: { startedAt: true, endedAt: true },
    }),
    // A tenant hears of the domains its pools are in only.
    prisma.vdiDomain.findMany({
      where: user.provider ? {} : { pools: { some: { tenantId: user.tenantId } } }, select: { id: true, name: true, controllers: true, updatedAt: true }, orderBy: { name: "asc" },
    }),
    preparedNames(user.tenantId),
    prisma.vdiUser.count({ where: { tenantId: user.tenantId, sessions: { some: { endedAt: null } } } }),
    licenceOf(),
  ])

  const desktops = Object.fromEntries(STATES.map(s => [s, 0])) as Record<(typeof STATES)[number], number>
  const alerts: VdiOverviewAlert[] = []
  for (const p of pools) {
    for (const d of p.desktops) {
      if (!isApps(p) && (STATES as readonly string[]).includes(d.state)) desktops[d.state as (typeof STATES)[number]]++
      if (d.state === "error") alerts.push({ kind: "desktop_error", desktopId: d.id, poolId: p.id, name: d.name, ...(d.error ? { code: d.error } : {}) })
    }
    // A pool being deleted is not "full", nor one made before RDP, which hands nothing out; desktops being deleted free their slot.
    const live = p.desktops.filter(d => SLOT_STATES.includes(d.state)).length
    const ready = p.desktops.filter(d => d.state === "ready").length
    // Nor one of applications: it always has all its servers, and people share them.
    if (!isApps(p) && offersRdp(p) && p.enabled && !p.deletingAt && live >= p.maxSize && ready === 0) alerts.push({ kind: "pool_full", poolId: p.id, name: p.name })
    if (p.lastError) alerts.push({ kind: "pool_error", poolId: p.id, name: p.name, code: p.lastError })
    const stuck = p.desktops.filter(isStuck).length
    if (stuck > 0) alerts.push({ kind: "computers_stuck", poolId: p.id, name: p.name, count: stuck })
    if (isApps(p) && !p.licenseServer) {
      for (const d of p.desktops) {
        const days = d.state === "ready" ? storedInfo(d)?.trialDays : null
        if (typeof days === "number" && days <= APPS_LIMITS.trialWarningDays) alerts.push({ kind: "server_trial_ending", desktopId: d.id, poolId: p.id, name: d.name, count: days })
      }
    }
  }
  // Those being destroyed left aside, as in the list of the pools.
  const servers = pools.filter(isApps).flatMap(p => p.desktops).filter(d => d.state !== "deleting")

  const now = nowMs
  const portalAlerts: VdiOverviewAlert[] = (portals ?? []).filter(p => !p.lastSeenAt).map(p => ({ kind: "portal_never_seen", portalId: p.id, name: p.name }))

  const domainAlerts = domains.flatMap((d): VdiOverviewAlert[] => {
    const state = domainState(d)
    // Its account and its controllers are the provider's business: to a tenant, it does not answer.
    return state.status === "trouble" ? [{ kind: user.provider ? DOMAIN_ALERTS[state.code] : "domain_unreachable", domainId: d.id, name: d.name }] : []
  })

  // One inventory read per distinct connection; an unreachable cluster says nothing.
  const connectionIds = [...new Set(pools.map(p => p.connectionId))]
  const answers = await Promise.all(connectionIds.map(async id => [id, await guestsOf(id).catch(() => null)] as const))
  const guestMaps = new Map(answers)
  // Node capacity is the provider's infrastructure: another tenant never gets it.
  const capacities = new Map(await Promise.all(connectionIds.map(async id => [id, user.provider ? await capacitiesOf(id).catch(() => null) : null] as const)))
  const connections = connectionIds.length > 0 ? await prisma.connection.findMany({ where: { id: { in: connectionIds } }, select: { id: true, name: true } }) : []
  const connectionNames = new Map(connections.map(c => [c.id, c.name]))
  const nodeAgg = new Map<string, { connectionId: string; node: string; cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; desktops: number; running: number; nodeCpuTotal: number | null; nodeMemTotal: number | null }>()
  let resources: { cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; running: number } | null = null
  if (answers.some(([, g]) => g)) {
    resources = { cpuUsed: 0, cpuTotal: 0, memUsed: 0, memTotal: 0, running: 0 }
    for (const p of pools) {
      const guests = guestMaps.get(p.connectionId)
      if (!guests) continue
      for (const d of p.desktops) {
        const g = guests.get(d.vmid)
        if (!g) continue
        const key = `${p.connectionId}\u0000${g.node}`
        const n = nodeAgg.get(key) ?? { connectionId: p.connectionId, node: g.node, cpuUsed: 0, cpuTotal: 0, memUsed: 0, memTotal: 0, desktops: 0, running: 0, nodeCpuTotal: capacities.get(p.connectionId)?.get(g.node)?.cpu ?? null, nodeMemTotal: capacities.get(p.connectionId)?.get(g.node)?.mem ?? null }
        // A server counts for its load, not as a desktop.
        const isDesktop = !isApps(p)
        if (isDesktop) n.desktops++
        n.cpuTotal += g.maxcpu ?? 0
        n.memTotal += g.maxmem ?? 0
        nodeAgg.set(key, n)
        if (g.status === "running") {
          if (isDesktop) n.running++
          n.cpuUsed += (g.cpu ?? 0) * (g.maxcpu ?? 0)
          n.memUsed += g.mem ?? 0
        }
        resources.cpuTotal += g.maxcpu ?? 0
        resources.memTotal += g.maxmem ?? 0
        if (g.status === "running") {
          if (isDesktop) resources.running++
          resources.cpuUsed += (g.cpu ?? 0) * (g.maxcpu ?? 0)
          resources.memUsed += g.mem ?? 0
        }
      }
    }
  }

  const sessions24h = Array.from({ length: 24 }, (_, i) => {
    const from = curveStart + i * HOUR_MS
    return { hour: new Date(from).toISOString(), concurrent: peakConcurrent(windowSessions, from, from + HOUR_MS, nowMs) }
  })

  const licence = held && licenceViewFor(user.provider, held)
  const licenceAlerts: VdiOverviewAlert[] = []
  if (licence?.provider && licence.term === "ended") licenceAlerts.push({ kind: "licence_ended", name: "" })
  if (licence && (licence.provider === false ? licence.over : licence.level === "over" || licence.growthRefused === "licence_over")) licenceAlerts.push({ kind: "licence_over", name: "" })

  return {
    sessions24h,
    peakSessions24h: Math.max(0, ...sessions24h.map(p => p.concurrent)),
    nodes: [...nodeAgg.values()],
    desktops,
    /** Null without a pool of applications. `sessions`: people signed in at the last looks, nobody on a server that is off. */
    servers: pools.some(isApps)
      ? { total: servers.length, ready: servers.filter(d => d.state === "ready").length, maintenance: servers.filter(d => d.maintenanceAt !== null).length, sessions: pools.filter(isApps).reduce((sum, p) => sum + seenSessions(p.desktops, guestMaps.get(p.connectionId) ?? null), 0) }
      : null,
    openSessions,
    /** The people of this tenant with an open session; those of all, which the licence counts, are in `licence`, for the provider. */
    connected,
    licence,
    vdiUsers,
    portals: portals ? { total: portals.length, online: portals.filter(p => p.lastSeenAt && now - p.lastSeenAt.getTime() < PORTAL_ONLINE_MS).length } : null,
    resources,
    pools: pools.map(p => {
      const count = (...states: string[]) => p.desktops.filter(d => states.includes(d.state)).length
      const byState = Object.fromEntries(STATES.map(s => [s, count(s)])) as Record<(typeof STATES)[number], number>
      const templateName = prepared.get(vmKey(p.connectionId, p.templateVmid))?.name ?? (guestMaps.get(p.connectionId)?.get(p.templateVmid)?.name || null)
      return { id: p.id, name: p.name, type: isApps(p) ? "apps" as const : "persistent" as const, templateName, connectionName: p.vdc?.name ?? connectionNames.get(p.connectionId) ?? p.connectionId, byState, enabled: p.enabled, maxSize: p.maxSize, ready: count("ready"), held: count("assigned", "in_use"), total: p.desktops.length, lastError: p.lastError }
    }),
    alerts: [...licenceAlerts, ...domainAlerts, ...alerts, ...portalAlerts],
    recentSessions: (await toSessionRows(sessionRows, { tenantId: user.tenantId })).map(s => ({ ...s, durationSeconds: Math.max(0, Math.floor(((s.endedAt?.getTime() ?? nowMs) - s.startedAt.getTime()) / 1000)) })),
  }
}

export type VdiOverview = Awaited<ReturnType<typeof buildVdiOverview>>
