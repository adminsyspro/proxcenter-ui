// src/lib/vdc/restoreGuard.ts
// What a vDC tenant may restore, and what the restored guest draws on its
// vDC. The restore runs with the connection's own Proxmox credentials, which
// read every backup of the storage and write anywhere: the tenant's limits are
// decided here, before anything is written.
import { NextResponse } from 'next/server'

import { parseArchiveConfig } from '@/lib/gpu/vdcGuard'
import { safeLog } from '@/lib/log/sanitize'
import { pveFetch } from '@/lib/proxmox/client'
import { guestUidFromMeta } from '@/lib/proxmox/guestIdentity'
import type { InfraScope } from '@/lib/tenant/infraScope'
import { checkVmidAgainstTenantRange } from '@/lib/tenant/vmidRange'

import { isPolicyRestrictive } from './computePolicy'
import { copiedDeviceRefusal } from './copiedDevices'
import { cpuHold, cpuToKeep, type KeptCpu } from './cpuKeep'
import { isTenantPbsStorage, PBS_SNAPSHOT_RE, splitVolume } from './fileRestoreScope'
import { computeDemand, diskDemand, GuestDemandError, type GuestType } from './guestDemand'
import { tenantGuestVisibility } from './guestScope'
import { checkAndReserveVdcQuota, type VdcResolveResult } from './quota'
import { quotaUnverifiableResponse } from './quotaHttp'
import { writableStoragesFor } from './scope'
import { getAllowedNetworksForTenant, validateNetAgainstScope } from './vnets'

type PveConn = Parameters<typeof pveFetch>[0]
type GuestConfig = Record<string, unknown>

const VZDUMP_RE = /^backup\/vzdump-(qemu|lxc|openvz)-(\d+)-\d{4}_\d{2}_\d{2}-\d{2}_\d{2}_\d{2}\.[a-z0-9.]+$/

/** The guest a backup volume was taken from, read from its name; null when the name is not one PVE gives. */
export function backupGuest(volume: string): { type: GuestType; vmid: string; pbs: boolean } | null {
  const { path } = splitVolume(volume)
  const pbs = PBS_SNAPSHOT_RE.exec(path)
  if (pbs) return { type: pbs[1] === 'vm' ? 'qemu' : 'lxc', vmid: pbs[2], pbs: true }
  const vzdump = VZDUMP_RE.exec(path)
  return vzdump ? { type: vzdump[1] === 'qemu' ? 'qemu' : 'lxc', vmid: vzdump[2], pbs: false } : null
}

function creationTime(meta: unknown): string | null {
  return /(?:^|,)\s*ctime=(\d+)/.exec(typeof meta === 'string' ? meta : '')?.[1] ?? null
}

function macAddresses(config: GuestConfig): Set<string> {
  const macs = new Set<string>()
  for (const [key, value] of Object.entries(config)) {
    if (!/^net\d+$/.test(key)) continue
    const mac = /(?:[0-9a-f]{2}:){5}[0-9a-f]{2}/i.exec(String(value ?? ''))?.[0]
    if (mac) macs.add(mac.toUpperCase())
  }
  return macs
}

/**
 * Whether a backed-up config is the one of a given guest. A VMID is given
 * again once its guest is deleted, so it does not name a guest by itself: the
 * identity Proxmox VE 9.3 keeps decides, else the creation time, else a
 * network card both carry. Nothing to compare is not a match.
 */
export function sameGuest(backup: GuestConfig, guest: GuestConfig): boolean {
  for (const mark of [guestUidFromMeta, creationTime]) {
    const [was, is] = [mark(backup.meta), mark(guest.meta)]
    if (was && is) return was === is
  }
  const macs = macAddresses(guest)
  return [...macAddresses(backup)].some(mac => macs.has(mac))
}

export interface TenantBackup {
  tenantId: string
  connectionId: string
  conn: PveConn
  infra: InfraScope & { kind: 'iaas' }
  /** Node the backup storage is read on. */
  node: string
  /** Fully qualified backup volume. */
  archive: string
  /** The backup was named by its PBS coordinates, already held to the tenant's own namespaces. */
  sourceVerified?: boolean
}

/**
 * The config inside a backup of the tenant's: any snapshot of a PBS namespace
 * bound to its vDC, else a backup of a guest it holds now. 'foreign' for any
 * other one, 'unreadable' when it cannot be told.
 */
export async function readTenantBackup(b: TenantBackup): Promise<GuestConfig | 'foreign' | 'unreadable'> {
  const source = backupGuest(b.archive)
  if (!source) return 'foreign'
  const bound = source.pbs &&
    (b.sourceVerified || await isTenantPbsStorage(b.tenantId, b.connectionId, splitVolume(b.archive).prefix ?? ''))

  try {
    let guestNode = ''
    if (!bound) {
      const resources = await pveFetch<unknown>(b.conn, '/cluster/resources?type=vm')
      if (!Array.isArray(resources)) return 'unreadable'
      const visible = await tenantGuestVisibility(b.tenantId, b.conn, b.connectionId, { infra: b.infra, resources })
      if (visible instanceof Response) return 'unreadable'
      if (!visible.has(source.type, source.vmid)) return 'foreign'
      guestNode = String(resources.find(row => row?.type === source.type && String(row?.vmid) === source.vmid)?.node ?? '')
    }
    const text = await pveFetch<unknown>(b.conn, `/nodes/${encodeURIComponent(b.node)}/vzdump/extractconfig?volume=${encodeURIComponent(b.archive)}`)
    if (typeof text !== 'string') return 'unreadable'
    const backup = parseArchiveConfig(text)
    if (bound) return backup
    return sameGuest(backup, await readGuestConfig(b.conn, guestNode, source.type, source.vmid)) ? backup : 'foreign'
  } catch (e: any) {
    console.warn(`[vdc-backup] backup unreadable: ${safeLog(e?.message ?? e)}`)
    return 'unreadable'
  }
}

async function readGuestConfig(conn: PveConn, node: string, type: string, vmid: string): Promise<GuestConfig> {
  const path = `/nodes/${encodeURIComponent(node)}/${type === 'lxc' ? 'lxc' : 'qemu'}/${encodeURIComponent(vmid)}/config`
  return (await pveFetch<GuestConfig | null>(conn, path)) ?? {}
}

const refuse = (error: string, status: number) => ({ denied: NextResponse.json({ error }, { status }) })
const unreadable = () => refuse('Unable to verify this backup right now. Please retry in a moment.', 503)
const notYours = () => refuse('This backup does not belong to a guest of your vDC.', 403)

export interface TenantRestore extends TenantBackup {
  /** The vDC that receives the guest. */
  vdc: VdcResolveResult
  type: GuestType
  vmid: string
  /** Storage the disks are restored on; each returns to its own when absent. */
  targetStorage?: string
  /** The guest the restore replaces, already checked to be the tenant's. */
  overwritten: { node: string; type: string } | null
  /** Settings the caller sends over the backed-up ones. */
  overrides: { memory?: unknown; cores?: unknown; sockets?: unknown }
}

/**
 * Judges a restore of a vDC tenant before it is started:
 * - the backup is one of its own (readTenantBackup);
 * - a new guest takes a VMID of the tenant's range;
 * - its disks and its network cards land on storages and networks of the vDC;
 * - it brings no device of the host the replaced guest does not have;
 * - it fits the quota, a replaced guest giving back what it used.
 *
 * On success the quota stays reserved until `release` is called, and `cpu`
 * holds the CPU settings the restored guest must keep.
 */
export async function guardTenantRestore(r: TenantRestore): Promise<{ denied: Response } | { release: () => void; cpu?: KeptCpu }> {
  if (backupGuest(r.archive)?.type !== r.type) return notYours()
  const backup = await readTenantBackup(r)
  if (backup === 'foreign') return notYours()
  if (backup === 'unreadable') return unreadable()

  let replaced: GuestConfig | null = null
  const held = cpuHold(r.connectionId, r.vmid)
  if (r.overwritten) {
    try {
      replaced = await readGuestConfig(r.conn, r.overwritten.node, r.overwritten.type, r.vmid)
    } catch {
      return unreadable()
    }
  } else {
    const range = await checkVmidAgainstTenantRange(r.tenantId, Number(r.vmid))
    if (!range.ok) return refuse(range.error ?? 'VMID refused', range.status ?? 400)
  }

  // Each disk goes back to the storage it was on when no target is named.
  const disks = diskDemand(r.type, backup, r.targetStorage)
  const writable = writableStoragesFor(r.infra.vdcScope, r.connectionId)
  const outside = Object.keys(disks.byStorage).find(storage => !writable.has(storage))
  if (outside) return refuse('A disk of this backup was on a storage your vDC cannot write to: choose a target storage.', 403)

  const networks = await getAllowedNetworksForTenant(r.tenantId, r.connectionId)
  for (const [key, value] of Object.entries(backup)) {
    // A card the replaced guest carries as it is brings nothing new.
    if (networks === null || !/^net\d+$/.test(key) || (replaced && replaced[key] === value)) continue
    const verdict = validateNetAgainstScope(String(value ?? ''), networks)
    if (verdict.ok === false) {
      return refuse(`Restore refused: interface ${key} of the backup is not on a network of your vDC (${verdict.error})`, 403)
    }
  }

  const device = await copiedDeviceRefusal({ connectionId: r.connectionId, type: r.type, source: backup, now: replaced, gpuNode: r.node })
  if (device) return { denied: device }

  let cpu: KeptCpu | null
  try {
    cpu = await restoredCpu(r, backup, replaced, held)
  } catch {
    return unreadable()
  }

  const reserved = await reserveQuota(r, backup, replaced, disks)
  return 'denied' in reserved || !cpu ? reserved : { ...reserved, cpu }
}

/**
 * The CPU settings a restore does not bring back: the ones the vDC locks, as
 * they are now on the guest the backup was taken from, while the tenant still
 * has it. Another guest that the restore overwrites leaves nothing of its own.
 */
async function restoredCpu(r: TenantRestore, backup: GuestConfig, replaced: GuestConfig | null, held: KeptCpu | undefined): Promise<KeptCpu | null> {
  const policy = r.vdc.computePolicy
  if (!isPolicyRestrictive(policy)) return null
  const keptFrom = (vmid: string, now: GuestConfig, held: KeptCpu | undefined) =>
    cpuToKeep({ conn: r.conn, connectionId: r.connectionId, node: r.node, type: r.type, vmid, policy, now, sources: [backup], held })

  const source = backupGuest(r.archive)!
  if (replaced && ((r.overwritten?.type === source.type && r.vmid === source.vmid) || sameGuest(backup, replaced))) return keptFrom(r.vmid, replaced, held)
  const resources = await pveFetch<unknown>(r.conn, '/cluster/resources?type=vm')
  if (!Array.isArray(resources)) throw new Error('the guests of the cluster are unreadable')
  const row = resources.find(guest => guest?.type === source.type && String(guest?.vmid) === source.vmid)
  if (!row) return null
  const visible = await tenantGuestVisibility(r.tenantId, r.conn, r.connectionId, { infra: r.infra, resources })
  if (visible instanceof Response) throw new Error('the guests of the tenant are unreadable')
  if (!visible.has(source.type, source.vmid)) return null
  const sourceHeld = cpuHold(r.connectionId, source.vmid)
  const now = await readGuestConfig(r.conn, String(row.node), source.type, source.vmid)
  return sameGuest(backup, now) ? keptFrom(source.vmid, now, sourceHeld) : null
}

/** The quota of the restored guest, checked and reserved as for a new one. */
async function reserveQuota(
  r: TenantRestore,
  backup: GuestConfig,
  replaced: GuestConfig | null,
  disks: ReturnType<typeof diskDemand>,
): Promise<{ denied: Response } | { release: () => void }> {
  try {
    const set = Object.fromEntries(Object.entries(r.overrides).filter(([, v]) => Boolean(v)))
    const wanted = computeDemand(r.type, { ...backup, ...set })
    if (wanted.vcpus === null && r.vdc.quota?.maxVcpus != null) {
      return refuse('This container has no CPU count: set one (cores) to restore it into a vDC that limits its vCPUs.', 400)
    }
    const oldType: GuestType = r.overwritten?.type === 'lxc' ? 'lxc' : 'qemu'
    const freedDisks = replaced ? diskDemand(oldType, replaced) : { totalMb: 0, byStorage: {} as Record<string, number> }
    const grown = (now: number, before = 0) => Math.max(0, now - before)

    const check = await checkAndReserveVdcQuota(r.connectionId, r.vdc.poolName, r.vdc.quota, {
      type: replaced ? 'config' : 'create',
      target: wanted,
      addStorageMb: grown(disks.totalMb, freedDisks.totalMb),
      addStorageMbByStorage: Object.fromEntries(
        Object.entries(disks.byStorage).map(([storage, mb]) => [storage, grown(mb, freedDisks.byStorage[storage])]),
      ),
      addVms: replaced ? 0 : 1,
    }, r.vdc.storagePolicies, r.node, r.vmid)
    if (check.allowed) return { release: check.release }
    return {
      denied: NextResponse.json(
        { error: 'Quota exceeded', violations: check.violations, currentUsage: check.currentUsage },
        { status: 409 },
      ),
    }
  } catch (e) {
    if (e instanceof GuestDemandError) return refuse(e.message, 400)
    const unverifiable = quotaUnverifiableResponse(e)
    if (unverifiable) return { denied: unverifiable }
    throw e
  }
}
