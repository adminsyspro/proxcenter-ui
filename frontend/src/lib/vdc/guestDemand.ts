// src/lib/vdc/guestDemand.ts
// What a guest configuration draws on the quota of its vDC, read from the
// request that creates or changes it, or from the config of a backup.
//
// A value is counted only when it is read the way PVE reads it. One that is
// not is refused (GuestDemandError): counted as nothing, it would pass any
// quota.
import { guestConfigVolumes } from '@/lib/inventory/guestConfigDisks'
import { parseMemoryProperty } from '@/lib/proxmox/memoryProperty'

import { AUX_DISK_KEY_RE, DATA_DISK_KEY_RE, LXC_DISK_KEY_RE, parseDriveString, parsePveSizeToMb } from './drives'

export type GuestType = 'qemu' | 'lxc'

/** A sizing value PVE would not read as a plain number. */
export class GuestDemandError extends Error {}

const DEFAULT_RAM_MB = 512

const absent = (raw: unknown) => raw === undefined || raw === null || raw === ''

function wholeNumber(key: string, raw: unknown): number {
  const text = typeof raw === 'number' || typeof raw === 'string' ? String(raw) : ''
  if (!/^\d{1,9}$/.test(text)) throw new GuestDemandError(`${key}: expected a whole number.`)
  return Number(text)
}

/** The RAM in MiB of a `memory` value, PVE's default when absent. */
function ramOf(raw: unknown): number {
  if (absent(raw)) return DEFAULT_RAM_MB
  const { current } = parseMemoryProperty(raw)
  if (current === null || !Number.isInteger(current) || current < 0) {
    throw new GuestDemandError('memory: expected a whole number of MiB.')
  }
  return current
}

/**
 * The vCPUs and the RAM of a guest configuration, counted as PVE counts them
 * in the usage of a pool: `vcpus` when set, else sockets times cores.
 * `vcpus` is null for a container without `cores`: it may use every CPU of
 * its host.
 */
export function computeDemand(type: GuestType, config: Record<string, unknown>): { vcpus: number | null; ramMb: number } {
  const ramMb = ramOf(config.memory)
  const cores = absent(config.cores) ? null : wholeNumber('cores', config.cores)
  if (type === 'lxc') return { vcpus: cores, ramMb }

  const sockets = absent(config.sockets) ? 1 : wholeNumber('sockets', config.sockets)
  const online = absent(config.vcpus) ? 0 : wholeNumber('vcpus', config.vcpus)
  return { vcpus: online || sockets * (cores ?? 1), ramMb }
}

export interface DiskDemand {
  totalMb: number
  byStorage: Record<string, number>
}

/**
 * The size of the disks a configuration carries, on `target` when given, else
 * on the storage each one names. Optical drives, detached volumes and the
 * disks a VM keeps out of its backups are not counted. A disk without a size
 * still names its storage.
 */
export function diskDemand(type: GuestType, config: Record<string, unknown>, target?: string): DiskDemand {
  const demand: DiskDemand = { totalMb: 0, byStorage: {} }
  for (const [key, value] of Object.entries(config)) {
    const isDisk = type === 'lxc' ? LXC_DISK_KEY_RE.test(key) : DATA_DISK_KEY_RE.test(key) || AUX_DISK_KEY_RE.test(key)
    if (!isDisk || key.startsWith('unused')) continue
    const parsed = parseDriveString(String(value ?? ''))
    if (parsed.ok === false || parsed.drive.storage === null || parsed.drive.isCdrom) continue
    const option = (name: string) => parsed.drive.opts.find(([k]) => k === name)?.[1]
    if (type === 'qemu' && option('backup') === '0') continue
    const size = option('size')
    const mb = size ? parsePveSizeToMb(size) : 0
    const storage = target ?? parsed.drive.storage
    demand.byStorage[storage] = (demand.byStorage[storage] ?? 0) + mb
    demand.totalMb += mb
  }
  return demand
}

/**
 * What a copy of a guest draws, its disks landing on `target` when given. A
 * guest waiting for its next start has two configurations: each disk counts at
 * the larger of its two sizes, and each storage at the most one of them puts
 * on it. The disks counted are those the usage of the copy will show.
 */
export function copiedDiskDemand(type: GuestType, configs: Array<Record<string, unknown>>, target?: string): DiskDemand {
  const toMb = (bytes: number) => Math.round(bytes / 1048576)
  const byKey = new Map<string, number>()
  const byStorage = new Map<string, number>()
  for (const config of configs) {
    const here = new Map<string, number>()
    for (const { key, volume, bytes } of guestConfigVolumes(config, type)) {
      if (bytes <= 0) continue
      byKey.set(key, Math.max(byKey.get(key) ?? 0, bytes))
      const storage = volume.split(':', 1)[0]
      here.set(storage, (here.get(storage) ?? 0) + bytes)
    }
    for (const [storage, bytes] of here) byStorage.set(storage, Math.max(byStorage.get(storage) ?? 0, bytes))
  }
  const totalMb = toMb([...byKey.values()].reduce((sum, bytes) => sum + bytes, 0))
  if (target) return { totalMb, byStorage: totalMb > 0 ? { [target]: totalMb } : {} }
  return { totalMb, byStorage: Object.fromEntries([...byStorage].map(([storage, bytes]) => [storage, toMb(bytes)])) }
}
