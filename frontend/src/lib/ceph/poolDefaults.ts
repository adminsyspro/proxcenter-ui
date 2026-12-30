import type { ProxmoxClientOptions } from '@/lib/proxmox/client'
import { pveFetch } from '@/lib/proxmox/client'

import { onCephNode } from './cephNode'
import type { StretchReading } from './stretchReadiness'

/*
   The size a new pool gets, read once from ceph.conf and the configuration database of the monitors
   through PVE (`ceph/cfg/value`, which merges them as Ceph does). PVE leaves out what nobody set:
   Ceph's own defaults apply then.
*/

const CEPH_DEFAULT_SIZE = 3
const KEYS = ['global', 'mon'].flatMap(s => [`${s}:osd_pool_default_size`, `${s}:osd_pool_default_min_size`]).join(';')

type Section = Record<string, unknown> | undefined

/** A set value that is no number is an unreadable answer (NaN), not a default. */
function setting(config: Record<string, Section>, key: string, fallback: number): number {
  const v = config.mon?.[key] ?? config.global?.[key]

  return v === undefined || v === null ? fallback : Number(v)
}

/** Size and min_size as the monitors apply them: an unset (0) min_size is size minus its half, a set one never exceeds size. */
export function poolDefaultsOf(answer: unknown): StretchReading['defaults'] {
  if (answer === null || typeof answer !== 'object') return null

  const config = answer as Record<string, Section>
  const size = setting(config, 'osd-pool-default-size', CEPH_DEFAULT_SIZE)
  const min = setting(config, 'osd-pool-default-min-size', 0)

  if (!Number.isInteger(size) || !Number.isInteger(min) || size < 1 || min < 0) return null

  return { size, minSize: min === 0 ? size - Math.floor(size / 2) : Math.min(min, size) }
}

/** Null when PVE refuses the read or is too old for it. */
export async function readPoolDefaults(conn: ProxmoxClientOptions, order: readonly string[]): Promise<StretchReading['defaults']> {
  const read = (n: string) => pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(n)}/ceph/cfg/value?config-keys=${encodeURIComponent(KEYS)}`)

  return onCephNode(order, read).then(r => poolDefaultsOf(r.value), () => null)
}
