// Whether the Proxmox VMs behind the nodes of a Kubernetes cluster are backed
// up: the PVE backup job that selects each one (same rules as the Backups
// page), and its latest point on a Proxmox Backup Server. The node VM is the
// one the overview already matches (recorded at deployment, else by name,
// only among the VMs the caller may see). Cheap on purpose: the guests come
// from the same per-connection cache as that match, the jobs are one
// /cluster/backup per connection kept five minutes, and the PBS points come
// from the PBS cache, never waited for when it is cold.

import { prisma as globalPrisma } from '@/lib/db/prisma'
import { getSessionPrisma } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { getSetting } from '@/lib/db/settings'
import { pveFetch } from '@/lib/proxmox/client'
import { getConnectionById } from '@/lib/connections/getConnection'
import {
  coverageSettingsFromThresholds, evaluateGuest, type UncoveredReason, type VzdumpJob,
} from '@/lib/backups/coverage'
import { buildFleetBackupFreshness } from '@/lib/backups/freshness'
import { guestsOf, resolveNodeVms, type NodeVm, type PveGuestRow } from './nodeVms'

/** Flat on purpose: tsconfig runs without strict, where a union on `covered` does not narrow. */
export interface NodeCoverage {
  covered: boolean
  /** Why not, when not covered. */
  reason?: UncoveredReason | 'opted_out' | 'jobs_unreadable'
  /** The jobs that cover it, or those behind the reason. */
  jobIds: string[]
}

export interface NodeBackup {
  node: string
  /** The VM behind the node, when one was matched and may be shown. */
  vm: { connectionId: string; connectionName: string; pveNode: string; vmid: number; name: string; type: 'qemu' | 'lxc'; status: string | null } | null
  /** Why no VM is shown (see NodeVm). */
  unmatched?: NodeVm['reason']
  coverage: NodeCoverage | null
  /** The latest point on a PBS the caller sees, null when none was found. */
  latest: { at: string; pbs: string | null; verified: boolean | null } | null
}

export interface NodeBackupsReport {
  nodes: NodeBackup[]
  /** The PBS cache was cold: the latest points are being read, ask again shortly. */
  pending: boolean
  /** The opt-out tag the coverage honours (`no-backup` by default), '' when disabled. */
  excludeTag: string
}

const JOBS_TTL_MS = 5 * 60_000
const FAILED_TTL_MS = 30_000
const FETCH_TIMEOUT_MS = 10_000
const jobsCache = new Map<string, { at: number; jobs: VzdumpJob[] | null }>()

export function clearNodeBackupsCache(): void {
  jobsCache.clear()
}

/** The backup jobs of a connection, or null when it did not answer. */
async function jobsOf(connectionId: string): Promise<VzdumpJob[] | null> {
  const hit = jobsCache.get(connectionId)
  if (hit && Date.now() - hit.at < (hit.jobs ? JOBS_TTL_MS : FAILED_TTL_MS)) return hit.jobs
  let jobs: VzdumpJob[] | null
  try {
    jobs = (await pveFetch<VzdumpJob[]>(await getConnectionById(connectionId), '/cluster/backup', {}, { timeoutMs: FETCH_TIMEOUT_MS })) ?? []
  } catch {
    jobs = null
  }
  jobsCache.set(connectionId, { at: Date.now(), jobs })
  return jobs
}

type InfraScope = Awaited<ReturnType<typeof getTenantInfrastructureScope>>

/** The PBS servers whose backups the caller may read: the tenant's own, a vDC's bound ones, or all for the provider. */
async function visiblePbsIds(infra: InfraScope): Promise<Set<string>> {
  const client = infra.kind === 'msp' ? await getSessionPrisma() : globalPrisma
  const where: { type: 'pbs'; id?: { in: string[] } } = { type: 'pbs' }
  if (infra.kind === 'iaas') where.id = { in: [...infra.vdcScope.pbsConnectionIds] }
  const rows = await client.connection.findMany({ where, select: { id: true } })
  return new Set(rows.map(r => r.id))
}

/** One node: its VM's coverage by the jobs of its connection, the opt-out tag first. */
export function coverageOf(guest: PveGuestRow, jobs: VzdumpJob[] | null, excludeTag: string): NodeCoverage {
  if (jobs === null) return { covered: false, reason: 'jobs_unreadable', jobIds: [] }
  const verdict = evaluateGuest(
    { connId: guest.connectionId, node: guest.node, vmid: String(guest.vmid), type: guest.type, name: guest.name, tags: guest.tags, pool: guest.pool ?? null },
    jobs,
  )
  if (verdict.covered === true) return verdict
  const tag = excludeTag.trim().toLowerCase()
  if (tag && (guest.tags ?? []).some(t => t.toLowerCase() === tag)) return { covered: false, reason: 'opted_out', jobIds: [] }
  return verdict
}

/** The backup state of the VM behind each of `nodes`. */
export async function resolveNodeBackups(tenantId: string, clusterId: string, nodes: string[]): Promise<NodeBackupsReport> {
  const [{ nodes: vms }, thresholds, infra] = await Promise.all([
    resolveNodeVms(tenantId, clusterId, nodes),
    getSetting('alert_thresholds', tenantId),
    getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true }),
  ])
  // Job ids are provider configuration: a vDC tenant gets the reason only, as on the Backups page.
  const jobIdsShown = infra.kind !== 'iaas'
  const { excludeTag } = coverageSettingsFromThresholds(thresholds)
  const linked = vms.filter(v => v.link !== 'none' && v.connectionId && v.vmid !== undefined)

  // The guest rows come from the cache the match just filled: no new call.
  const connections = [...new Set(linked.map(v => v.connectionId as string))]
  const read = await Promise.all(connections.map(async id => {
    const conn = await globalPrisma.connection.findUnique({ where: { id }, select: { id: true, name: true, tenantId: true } })
    const [guests, jobs] = conn ? await Promise.all([guestsOf(conn), jobsOf(id)]) : [null, null]
    return { id, guests: guests ?? [], jobs }
  }))
  const byConnection = new Map(read.map(r => [r.id, r]))
  const rowOf = (v: NodeVm) => byConnection.get(v.connectionId as string)?.guests.find(g => g.vmid === v.vmid) ?? null

  const rows = linked.map(v => rowOf(v)).filter((g): g is PveGuestRow => g !== null)
  const freshness = rows.length > 0
    ? await buildFleetBackupFreshness({
      tenantId,
      visibleConnectionIds: await visiblePbsIds(infra),
      guests: rows.map(g => ({ connId: g.connectionId, connectionName: g.connectionName, vmid: String(g.vmid), type: g.type })),
      nonBlocking: true,
    })
    : { guests: [], warnings: [], pending: false }
  const latestOf = (g: PveGuestRow) => freshness.guests.find(f => f.connId === g.connectionId && f.vmid === String(g.vmid)) ?? null

  return {
    nodes: vms.map<NodeBackup>(v => {
      const g = v.link === 'none' ? null : rowOf(v)
      if (!g) return { node: v.node, vm: null, unmatched: v.reason ?? 'gone', coverage: null, latest: null }
      const f = latestOf(g)
      const coverage = coverageOf(g, byConnection.get(g.connectionId)?.jobs ?? null, excludeTag)
      return {
        node: v.node,
        vm: { connectionId: g.connectionId, connectionName: g.connectionName, pveNode: g.node, vmid: g.vmid, name: g.name, type: g.type, status: g.status ?? null },
        coverage: jobIdsShown ? coverage : { ...coverage, jobIds: [] },
        latest: f?.latestBackupIso ? { at: f.latestBackupIso, pbs: f.pbsConnectionName, verified: f.verified } : null,
      }
    }),
    pending: !!freshness.pending,
    excludeTag,
  }
}
