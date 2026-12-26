// src/lib/vdc/quota.ts
// vDC Quota Check Library
//
// Provides quota enforcement for tenant vDC operations. Both helpers are
// async — Prisma queries against the Postgres-backed vDC schema.

import { DEFAULT_TENANT_ID } from '@/lib/tenant'
import { pveFetch } from '@/lib/proxmox/client'
import type { PvePendingEntry } from '@/lib/gpu/guestConfigSource'
import { getConnectionById } from '@/lib/connections/getConnection'
import { readGuestDiskBytes } from '@/lib/inventory/guestDiskTotals'
import { prisma } from '@/lib/db/prisma'
import { withVdcLock } from '@/lib/gpu/vdcLock'

import { normalizeComputePolicyInput, type VdcComputePolicy } from './computePolicy'
import { computeDemand } from './guestDemand'
import { QuotaUnverifiableError } from './quotaErrors'
import { pendingVdcQuota, quotaPoolKey, reserveVdcQuota, type PendingQuota, type QuotaAmounts } from './quotaPending'

export { QuotaUnverifiableError } from './quotaErrors'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface QuotaOperation {
  type: 'create' | 'clone' | 'resize' | 'config' | 'snapshot' | 'backup'
  addVcpus?: number     // vCPUs requested (create/clone) or delta (config)
  addRamMb?: number     // RAM in MB requested or delta
  addStorageMb?: number // Storage in MB requested or delta
  addVms?: number       // Usually 1 for create/clone, 0 for config/resize
  addSnapshots?: number // 1 for snapshot create, 0 elsewhere
  addBackups?: number   // 1 for backup create, 0 elsewhere
  /** Size the guest ends up with (config, rollback, restore): what it gains is worked out here, instead of addVcpus / addRamMb. */
  target?: { vcpus: number | null; ramMb: number }
  addStorageMbByStorage?: Record<string, number> // Per-storage delta, keyed by storage id, for tier (storage policy) metering
}

export interface QuotaCheckResult {
  allowed: boolean
  violations: string[] // e.g. ["RAM: 252/256 GB, +8 GB exceeds quota"]
  currentUsage: { vcpus: number; ramMb: number; storageMb: number; vms: number; snapshots: number; backups: number }
}

type Sizing = { vcpus: number; ramMb: number }

export interface VdcResolveResult {
  vdcId: string
  poolName: string
  quota: {
    maxVcpus: number | null
    maxRamMb: number | null
    maxStorageMb: number | null
    maxVms: number | null
    maxSnapshots: number | null
    maxBackups: number | null
  } | null
  storagePolicies: Array<{ policyId: string; name: string; storageId: string; quotaMb: number | null }>
  computePolicy: VdcComputePolicy
  /** Blank VM creation allowed on this vDC (#1171). */
  allowBlankVms: boolean
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Format a value in MB as a human-readable string.
 * Values >= 1024 MB are shown in GB (1 decimal); otherwise in MB.
 */
function formatMb(mb: number): string {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`
  }
  return `${mb} MB`
}

// ---------------------------------------------------------------------------
// resolveVdcForTenant (async)
// ---------------------------------------------------------------------------

/**
 * Find the vDC for a tenant on a given connection.
 *
 * Returns null when no enforcement should apply:
 * - Default tenant (provider) is never restricted
 * - Tenants with no vDC on this connection are unrestricted
 *
 * Throws `Error('NODE_NOT_AUTHORIZED')` if the node is not in the vDC's
 * allowed node list (caller should catch this specific message).
 *
 * `vdcId` names the vDC when the caller already knows which one receives the
 * guest; the tenant's first vDC on the connection otherwise.
 */
export async function resolveVdcForTenant(
  tenantId: string,
  connectionId: string,
  node?: string,
  vdcId?: string,
): Promise<VdcResolveResult | null> {
  // 1. Default tenant = provider, no enforcement
  if (tenantId === DEFAULT_TENANT_ID) return null

  // 2. Find enabled vDC(s) for this tenant on this connection (load quota +
  // node names eagerly to keep this a single round-trip).
  const vdcRows = await prisma.vdc.findMany({
    where: { tenantId, connectionId, enabled: true, ...(vdcId ? { id: vdcId } : {}) },
    select: {
      id: true,
      pvePoolName: true,
      quota: true,
      cpuModelMode: true,
      cpuAllowedModels: true,
      cpuDefaultModel: true,
      cpuAdvancedSettings: true,
      allowBlankVms: true,
      nodes: { select: { nodeName: true } },
      storagePolicies: {
        select: { policyId: true, quotaMb: true, policy: { select: { name: true, storageId: true } } },
      },
    },
  })

  // 3. No vDC found - no enforcement
  if (vdcRows.length === 0) return null

  // 4. Pick first match (future: disambiguate by node when tenant has >1 vDC)
  const vdc = vdcRows[0]

  // 5. If node provided, verify it's in the authorized node list
  if (node && vdc.nodes.length > 0) {
    const authorizedNodes = new Set(vdc.nodes.map(n => n.nodeName))
    if (!authorizedNodes.has(node)) {
      throw new Error('NODE_NOT_AUTHORIZED')
    }
  }

  // 6. Project quota row
  const quota = vdc.quota
    ? {
        maxVcpus: vdc.quota.maxVcpus ?? null,
        maxRamMb: vdc.quota.maxRamMb ?? null,
        maxStorageMb: vdc.quota.maxStorageMb ?? null,
        maxVms: vdc.quota.maxVms ?? null,
        maxSnapshots: vdc.quota.maxSnapshots ?? null,
        maxBackups: vdc.quota.maxBackups ?? null,
      }
    : null

  // 7. Project storage-policy (tier) assignments
  const storagePolicies = vdc.storagePolicies.map(sp => ({
    policyId: sp.policyId,
    name: sp.policy.name,
    storageId: sp.policy.storageId,
    quotaMb: sp.quotaMb ?? null,
  }))

  // 8. Return result
  return {
    vdcId: vdc.id,
    poolName: vdc.pvePoolName,
    quota,
    storagePolicies,
    computePolicy: normalizeComputePolicyInput({
      cpuModelMode: vdc.cpuModelMode as VdcComputePolicy['cpuModelMode'],
      cpuAllowedModels: vdc.cpuAllowedModels,
      cpuDefaultModel: vdc.cpuDefaultModel,
      cpuAdvancedSettings: vdc.cpuAdvancedSettings,
    }),
    allowBlankVms: vdc.allowBlankVms === true,
  }
}

/** Volumes (images/rootdir) of the vDC's pool members on one storage, in MB.
 *  Returns null when the listing fails: checkVdcQuota then refuses an
 *  operation that draws on that tier (QuotaUnverifiableError). */
export async function getVdcStorageUsedMb(
  conn: any,
  node: string,
  storage: string,
  poolVmids: Set<number>,
): Promise<number | null> {
  try {
    const content = await pveFetch<any[]>(
      conn,
      `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`
    )
    let bytes = 0
    for (const vol of content || []) {
      if (vol?.content !== 'images' && vol?.content !== 'rootdir') continue
      if (!poolVmids.has(Number(vol?.vmid))) continue
      bytes += Number(vol?.size) || 0
    }
    return Math.round(bytes / 1048576)
  } catch (err: any) {
    console.warn(`[vdc/quota] content listing failed for "${storage}" on "${node}": ${err?.message}`)
    return null
  }
}

/**
 * What the creations still running add to the usage the pool shows
 * (roadmap#265). A creation whose guest has not joined the pool yet counts
 * whole. Once it joined, it counts once, at the larger of what the pool shows
 * and what was reserved: its disks are still being written, and a reservation
 * never shrinks a guest that already exists. The disks an existing guest
 * gains count on top of the ones it has.
 */
function pendingUsage(pending: PendingQuota[], vmMembers: any[], held: Sizing[], diskBytes: number[]): QuotaAmounts {
  const memberIndex = new Map<string, number>(vmMembers.map((m: any, i: number) => [String(m.vmid), i]))
  const add: QuotaAmounts = { vcpus: 0, ramMb: 0, storageMb: 0, vms: 0 }
  for (const p of pending) {
    const i = memberIndex.get(p.vmid)
    const shown = i === undefined
      ? { vcpus: 0, ramMb: 0, storageMb: 0 }
      : { ...held[i], storageMb: p.storageOnTop ? 0 : Math.round(diskBytes[i] / 1048576) }
    add.vcpus += Math.max(0, p.vcpus - shown.vcpus)
    add.ramMb += Math.max(0, p.ramMb - shown.ramMb)
    add.storageMb += Math.max(0, p.storageMb - shown.storageMb)
    if (i === undefined) add.vms += p.vms
  }
  return add
}

const CONFIG_READS_AT_ONCE = 8

/**
 * What each guest of the pool holds: the larger of what PVE last reported, of
 * the size it has now and of the one it takes at its next start. The report is
 * refreshed from time to time only: a guest changed a moment ago would count at
 * its former size.
 */
async function heldByGuests(conn: any, vmMembers: any[], readConfigs: boolean): Promise<Sizing[]> {
  const held: Sizing[] = vmMembers.map((m: any) => ({ vcpus: m.maxcpu || 0, ramMb: Math.round((m.maxmem || 0) / 1048576) }))
  if (!readConfigs) return held
  let next = 0
  const reader = async () => {
    for (let i = next++; i < vmMembers.length; i = next++) {
      const m = vmMembers[i]
      try {
        const rows = await pveFetch<PvePendingEntry[]>(conn, `/nodes/${encodeURIComponent(m.node)}/${m.type}/${encodeURIComponent(String(m.vmid))}/pending`)
        const now = Object.fromEntries((rows ?? []).map(r => [r.key, r.value]))
        const next = Object.fromEntries((rows ?? []).map(r => [r.key, Number(r.delete ?? 0) > 0 ? undefined : r.pending ?? r.value]))
        for (const asked of [computeDemand(m.type, now), computeDemand(m.type, next)]) {
          held[i] = { vcpus: Math.max(held[i].vcpus, asked.vcpus ?? 0), ramMb: Math.max(held[i].ramMb, asked.ramMb) }
        }
      } catch {
        // Gone, unreachable, or a value PVE alone reads: the reported size stands.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONFIG_READS_AT_ONCE, vmMembers.length) }, reader))
  return held
}

// ---------------------------------------------------------------------------
// checkVdcQuota (ASYNC - PVE API call)
// ---------------------------------------------------------------------------

/**
 * Perform a FRESH quota check against PVE pool usage.
 *
 * Queries the PVE pool API to get real-time resource usage, then compares
 * against the configured quota limits for the requested operation. `vmid` is
 * the guest an operation with a `target` changes.
 */
export async function checkVdcQuota(
  connectionId: string,
  poolName: string,
  quota: VdcResolveResult['quota'],
  operation: QuotaOperation,
  storagePolicies?: VdcResolveResult['storagePolicies'],
  node?: string,
  vmid?: string,
): Promise<QuotaCheckResult> {
  // 1. No quota configured AND no storage-policy tiers to meter - allow
  // everything. A vDC's per-storage-policy (tier) quota lives independently
  // of the global VdcQuota row: a vDC with quota === null (no VdcQuota row)
  // still needs its tier caps enforced, so only skip the whole PVE round-trip
  // when both are absent.
  if (!quota && (storagePolicies?.length ?? 0) === 0) {
    return {
      allowed: true,
      violations: [],
      currentUsage: { vcpus: 0, ramMb: 0, storageMb: 0, vms: 0, snapshots: 0, backups: 0 },
    }
  }

  // 2. Resolve the connection's owner tenantId
  const connRecord = await prisma.connection.findUnique({
    where: { id: connectionId },
    select: { tenantId: true },
  })
  if (!connRecord) {
    throw new Error(`Connection not found: ${connectionId}`)
  }

  // 3. Get full connection details for PVE API call
  const conn = await getConnectionById(connectionId, connRecord.tenantId)

  // 4. Fetch pool members from PVE
  let members: any[] = []
  try {
    const poolData = await pveFetch<{ members?: any[] }>(
      conn,
      `/pools/${encodeURIComponent(poolName)}`
    )
    members = poolData?.members || []
  } catch (err: any) {
    // Unreachable, or missing (the pool is created with the vDC, so its
    // absence is an anomaly): the usage is unknown, refuse rather than count 0.
    console.warn(
      `[vdc/quota] Failed to fetch pool "${poolName}" from PVE: ${err?.message}`
    )
    throw new QuotaUnverifiableError()
  }

  // 5. Filter to qemu/lxc types only
  const vmMembers = members.filter(
    (m: any) => m.type === 'qemu' || m.type === 'lxc'
  )

  // 6. Sum current usage
  let vcpus = 0
  let ramMb = 0
  let storageMb = 0
  let vms = vmMembers.length

  // #938: every disk of every member, read from its config. `maxdisk` is the
  // boot disk alone (0 for a VM whose boot order names no disk), and summing it
  // let a tenant run past maxStorageMb with multi-disk VMs. Read whenever the
  // vDC has a storage quota, so the usage a refusal reports is exact too.
  const meterStorage = !!quota && quota.maxStorageMb !== null
  const diskBytes = meterStorage
    ? await readGuestDiskBytes(conn, connectionId, vmMembers)
    : vmMembers.map((vm: any) => Number(vm.maxdisk) || 0)

  const sizes = !!operation.target || (operation.addVcpus ?? 0) > 0 || (operation.addRamMb ?? 0) > 0
  const meterSizing = !!quota && (quota.maxVcpus !== null || quota.maxRamMb !== null) && sizes
  const held = await heldByGuests(conn, vmMembers, meterSizing)

  vmMembers.forEach((_vm: any, i: number) => {
    vcpus += held[i].vcpus
    ramMb += held[i].ramMb
    storageMb += Math.round(diskBytes[i] / 1048576)
  })

  // Creations still running (roadmap#265), on top of what the pool shows.
  const pending = pendingVdcQuota(connectionId, poolName)
  const reserved = pendingUsage(pending, vmMembers, held, diskBytes)
  vcpus += reserved.vcpus
  ramMb += reserved.ramMb
  storageMb += reserved.storageMb
  vms += reserved.vms

  // Count snapshots across the pool (only fetched when the operation cares
  // about the snapshot quota — saves ~N PVE calls per ordinary create/resize).
  let snapshots = 0
  if (operation.type === 'snapshot' && quota && quota.maxSnapshots !== null) {
    const snapPromises = vmMembers.map(async (vm: any) => {
      try {
        const resType = vm.type === 'lxc' ? 'lxc' : 'qemu'
        const list = await pveFetch<any[]>(
          conn,
          `/nodes/${encodeURIComponent(vm.node)}/${resType}/${encodeURIComponent(String(vm.vmid))}/snapshot`
        )
        // PVE includes a synthetic "current" entry — exclude it.
        return (list || []).filter((s: any) => s.name !== 'current').length
      } catch { return 0 }
    })
    const counts = await Promise.all(snapPromises)
    snapshots = counts.reduce((acc, n) => acc + n, 0)
  }

  const currentUsage = { vcpus, ramMb, storageMb, vms, snapshots, backups: 0 }

  // 7. Check each quota field against requested operation
  const violations: string[] = []

  const { target } = operation
  const before = target ? held[vmMembers.findIndex((m: any) => String(m.vmid) === vmid)] : undefined
  const addVcpus = target ? Math.max(0, (target.vcpus ?? 0) - (before?.vcpus ?? 0)) : operation.addVcpus ?? 0
  const addRamMb = target ? Math.max(0, target.ramMb - (before?.ramMb ?? 0)) : operation.addRamMb ?? 0
  const addStorageMb = operation.addStorageMb ?? 0
  const addVms = operation.addVms ?? 0

  if (quota && quota.maxVcpus !== null && addVcpus > 0) {
    if (vcpus + addVcpus > quota.maxVcpus) {
      violations.push(
        `vCPUs: ${vcpus}/${quota.maxVcpus} used, +${addVcpus} requested exceeds quota`
      )
    }
  }

  if (quota && quota.maxRamMb !== null && addRamMb > 0) {
    if (ramMb + addRamMb > quota.maxRamMb) {
      violations.push(
        `RAM: ${formatMb(ramMb)}/${formatMb(quota.maxRamMb)} used, +${formatMb(addRamMb)} requested exceeds quota`
      )
    }
  }

  if (quota && quota.maxStorageMb !== null && addStorageMb > 0) {
    if (storageMb + addStorageMb > quota.maxStorageMb) {
      violations.push(
        `Storage: ${formatMb(storageMb)}/${formatMb(quota.maxStorageMb)} used, +${formatMb(addStorageMb)} requested exceeds quota`
      )
    }
  }

  if (quota && quota.maxVms !== null && addVms > 0) {
    if (vms + addVms > quota.maxVms) {
      violations.push(
        `VMs: ${vms}/${quota.maxVms} used, cannot create additional VM`
      )
    }
  }

  const addSnapshots = operation.addSnapshots ?? 0
  if (quota && quota.maxSnapshots !== null && addSnapshots > 0) {
    if (snapshots + addSnapshots > quota.maxSnapshots) {
      violations.push(
        `Snapshots: ${snapshots}/${quota.maxSnapshots} used, cannot create additional snapshot`
      )
    }
  }

  // Per-policy (tier) quota: metered from the storage content listing
  // filtered to the vDC's pool members (spec §7). It meters one storage at a
  // time, the global meter above meters the whole pool from the guest configs
  // (#938); the two coexist deliberately.
  const byStorage = operation.addStorageMbByStorage ?? {}
  const policyList = storagePolicies ?? []
  const meterNode = node ?? vmMembers[0]?.node
  if (policyList.length > 0 && meterNode) {
    const poolVmids = new Set(vmMembers.map((m: any) => Number(m.vmid)))
    for (const [storage, addMb] of Object.entries(byStorage)) {
      if (!(addMb > 0)) continue
      const policy = policyList.find(p => p.storageId === storage)
      if (!policy || policy.quotaMb === null) continue
      const listedMb = await getVdcStorageUsedMb(conn, meterNode, storage, poolVmids)
      if (listedMb === null) throw new QuotaUnverifiableError()
      const usedMb = listedMb + pending.reduce((acc, p) => acc + (p.storageMbByStorage?.[storage] ?? 0), 0)
      if (usedMb + addMb > policy.quotaMb) {
        violations.push(
          `Storage policy "${policy.name}" (${storage}): ${formatMb(usedMb)}/${formatMb(policy.quotaMb)} used, +${formatMb(addMb)} requested exceeds quota`
        )
      }
    }
  }

  // 8. Return result
  return {
    allowed: violations.length === 0,
    violations,
    currentUsage,
  }
}

// ---------------------------------------------------------------------------
// checkAndReserveVdcQuota (creation paths)
// ---------------------------------------------------------------------------

export type QuotaReservationResult = QuotaCheckResult & {
  /** Frees what was reserved. A no-op when nothing was (refused, or no quota). */
  release: () => void
}

/**
 * The quota check of a guest creation (create, clone, catalogue deployment) or
 * of a guest that grows (config, disk, rollback), with what it was admitted for
 * reserved in the same step (roadmap#265). Checks of the same pool run one at a
 * time, so requests sent in parallel see each other. The caller releases the
 * reservation when PVE has written the change, or right away when nothing is
 * started.
 */
export function checkAndReserveVdcQuota(
  connectionId: string,
  poolName: string,
  quota: VdcResolveResult['quota'],
  operation: QuotaOperation,
  storagePolicies: VdcResolveResult['storagePolicies'] | undefined,
  node: string | undefined,
  vmid: string,
): Promise<QuotaReservationResult> {
  return withVdcLock(quotaPoolKey(connectionId, poolName), async () => {
    const check = await checkVdcQuota(connectionId, poolName, quota, operation, storagePolicies, node, vmid)
    const metered = !!quota || (storagePolicies?.length ?? 0) > 0
    if (!check.allowed || !metered) return { ...check, release: () => {} }
    const release = reserveVdcQuota(connectionId, poolName, vmid, {
      // The whole size, not the gain: what the guest holds may still go down
      // in the pool figures before this change is written.
      vcpus: (operation.target ? operation.target.vcpus : operation.addVcpus) ?? 0,
      ramMb: (operation.target ? operation.target.ramMb : operation.addRamMb) ?? 0,
      storageMb: operation.addStorageMb ?? 0,
      vms: operation.addVms ?? 0,
      storageMbByStorage: operation.addStorageMbByStorage,
      storageOnTop: operation.type === 'config' || operation.type === 'resize',
    })
    return { ...check, release }
  })
}
