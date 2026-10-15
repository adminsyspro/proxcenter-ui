import { guestFallbackName } from '@/components/common/GuestGlyph'
import type { GuestType } from '@/lib/orchestrator/site-recovery.types'

/** connection id -> vmid -> guest kind, from the inventory of every cluster. */
export type GuestTypesByConn = Record<string, Record<number, GuestType>>

/** Mirror of the orchestrator's destinationVMID: the VMID of a guest's replica on the DR site. */
export function destinationVMID(prefix: number | undefined, vmid: number): number {
  if (!prefix) return vmid
  let multiplier = 1

  for (let i = 0; i < String(vmid).length; i++) multiplier *= 10

  return prefix * multiplier + vmid
}

/**
 * The kind of a replicated guest: the source inventory says, and the replica
 * on the DR site answers when the source is the site that is down.
 */
export function replicatedGuestType(
  vmTypesByConn: GuestTypesByConn | undefined,
  job: Readonly<{ source_cluster: string; target_cluster: string; vmid_prefix?: number }>,
  vmid: number,
): GuestType | undefined {
  return vmTypesByConn?.[job.source_cluster]?.[vmid] ?? vmTypesByConn?.[job.target_cluster]?.[destinationVMID(job.vmid_prefix, vmid)]
}

/** The kind of every guest a job carries, keyed by its source VMID. */
export function jobGuestTypes(
  vmTypesByConn: GuestTypesByConn | undefined,
  job: Readonly<{ source_cluster: string; target_cluster: string; vmid_prefix?: number; vm_ids?: number[] }>,
): Record<number, GuestType> {
  const types: Record<number, GuestType> = {}

  for (const vmid of job.vm_ids || []) {
    const type = replicatedGuestType(vmTypesByConn, job, vmid)

    if (type) types[vmid] = type
  }

  return types
}

/**
 * The kind of each guest of a recovery plan, keyed by VMID: read through the
 * job that replicates it, or on the source cluster when that job is gone.
 */
export function planGuestTypes(
  vmTypesByConn: GuestTypesByConn | undefined,
  plan: Readonly<{ source_cluster: string; vms?: Array<{ vm_id: number; replication_job_id: string }> }>,
  jobs: ReadonlyArray<{ id: string; source_cluster: string; target_cluster: string; vmid_prefix?: number }>,
): Record<number, GuestType> {
  const types: Record<number, GuestType> = {}

  for (const vm of plan.vms || []) {
    const job = jobs.find(j => j.id === vm.replication_job_id)
    const type = job ? replicatedGuestType(vmTypesByConn, job, vm.vm_id) : vmTypesByConn?.[plan.source_cluster]?.[vm.vm_id]

    if (type) types[vm.vm_id] = type
  }

  return types
}

/**
 * A plan or a result that only knows a guest by its VMID carries a "VM 100"
 * or "CT 100" placeholder, which says nothing a kind-aware name does not.
 */
export const isPlaceholderGuestName = (name: string) => /^(VM|CT) \d+$/.test(name)

/** The name of a guest, or "CT 101" / "VM 100" when it has none worth showing. */
export function guestDisplayName(name: string | undefined, type: GuestType | undefined, vmid: number): string {
  return name && !isPlaceholderGuestName(name) ? name : guestFallbackName(type, vmid)
}
