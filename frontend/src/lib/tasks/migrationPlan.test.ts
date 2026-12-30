import { describe, expect, it } from 'vitest'

import { migrationPlan, mirrorsLocalDisks } from './migrationPlan'

const GiB = 1024 ** 3
const MiB = 1024 ** 2

// Lab 28/12 (PVE 9.2 to 9.3): the drives are announced in one order and copied in another.
const CROSS_CLUSTER = [
  "2026-12-28 16:30:32 found local disk 'ZFS-Pool:vm-16630-disk-0' (attached)",
  "2026-12-28 16:30:32 Allocating volume for drive 'scsi0' on remote storage 'ZFS-Pool'..",
  "2026-12-28 16:30:33 Allocating volume for drive 'scsi4' on remote storage 'ZFS-Pool'..",
  "2026-12-28 16:30:34 Allocating volume for drive 'efidisk0' on remote storage 'ZFS-Pool'..",
  '2026-12-28 16:30:35 starting storage migration',
]
const CONFIG = {
  memory: '512',
  efidisk0: 'ZFS-Pool:vm-16630-disk-0,efitype=4m,size=1M',
  scsi0: 'ZFS-Pool:vm-16630-disk-1,size=1G',
  scsi4: 'ZFS-Pool:vm-16630-disk-2,size=3G',
  scsi5: 'Ceph:vm-16630-disk-3,size=50G',
  ide2: 'local:iso/debian.iso,media=cdrom,size=700M',
  tpmstate0: 'ZFS-Pool:vm-16630-disk-9,size=4M,version=v2.0',
  net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0',
}

describe('mirrorsLocalDisks', () => {
  it('is true once a live migration starts copying disks, false for an offline copy', () => {
    expect(mirrorsLocalDisks(CROSS_CLUSTER)).toBe(true)
    expect(mirrorsLocalDisks(['copying local disk images'])).toBe(false)
  })
})

describe('migrationPlan', () => {
  it('sizes the drives a cross-cluster migration allocates on the target', () => {
    const plan = migrationPlan(CROSS_CLUSTER, CONFIG)

    expect([...plan.disks]).toEqual([['efidisk0', MiB], ['scsi0', GiB], ['scsi4', 3 * GiB]])
    expect(plan.ramBytes).toBe(512 * MiB)
  })

  it('sizes the attached local volumes of a migration inside the cluster, not the shared ones, CD-ROM nor TPM state', () => {
    const plan = migrationPlan([
      "found local disk 'ZFS-Pool:vm-16630-disk-1' (attached)",
      "found local disk 'ZFS-Pool:vm-16630-disk-2' (attached)",
      "found local disk 'ZFS-Pool:vm-16630-disk-9' (attached)",
      "found local disk 'local:iso/debian.iso' (attached)",
      'starting storage migration',
    ], CONFIG)

    expect([...plan.disks]).toEqual([['scsi0', GiB], ['scsi4', 3 * GiB]])
  })

  it('reads the memory property string, and nothing when it is absent', () => {
    expect(migrationPlan([], { memory: 'current=2048' }).ramBytes).toBe(2 * GiB)
    expect(migrationPlan([], {}).ramBytes).toBe(0)
  })
})
