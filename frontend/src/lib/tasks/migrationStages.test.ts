import { describe, expect, it } from 'vitest'

import { migrationStages } from './migrationStages'

// Excerpts of real task logs taken on the lab clusters (PVE 9).
const LIVE_SHARED = [
  "2026-11-18 06:39:19 conntrack state migration not supported or disabled, active connections might get dropped",
  "2026-11-18 06:39:19 starting migration of VM 116 to node 'pve2' (10.42.0.102)",
  "2026-11-18 06:39:19 starting VM 116 on remote node 'pve2'",
  "2026-11-18 06:39:21 start remote tunnel",
  "2026-11-18 06:39:22 ssh tunnel ver 1",
  "2026-11-18 06:39:22 starting online/live migration on unix:/run/qemu-server/116.migrate",
  "2026-11-18 06:39:23 migration active, transferred 139.7 MiB of 2.0 GiB VM-state, 160.3 MiB/s",
  "2026-11-18 06:39:27 migration completed, transferred 794.4 MiB VM-state",
  "2026-11-18 06:39:27 migration status: completed",
  "2026-11-18 06:39:30 migration finished successfully (duration 00:00:11)",
  "TASK OK",
]
const LIVE_LOCAL_DISK = [
  "starting migration of VM 120 to node 'pve2' (10.42.0.102)",
  "found local disk 'ZFS-Pool:vm-120-disk-0' (attached)",
  "starting VM 120 on remote node 'pve2'",
  "start remote tunnel",
  "starting storage migration",
  "scsi0: start migration to nbd:unix:/run/qemu-server/120_nbd.migrate:exportname=drive-scsi0",
  "drive mirror is starting for drive-scsi0",
  "mirror-scsi0: transferred 1.2 GiB of 8.0 GiB (15.00%) in 3s",
]
const CONTAINER_RESTART = [
  "2026-11-18 07:08:15 shutdown CT 101",
  "2026-11-18 07:08:17 starting migration of CT 101 to node 'pve2' (10.42.0.102)",
  "2026-11-18 07:08:17 volume 'CephStoragePool:vm-101-disk-0' is on shared storage 'CephStoragePool'",
  "2026-11-18 07:08:17 start final cleanup",
  "2026-11-18 07:08:18 start container on target node",
  "2026-11-18 07:08:21 migration finished successfully (duration 00:00:06)",
  "TASK OK",
]
const CROSS_OFFLINE_ZFS = [
  "remote: started tunnel worker 'UPID:pve2-dr:002D971A:0920318A:6AFD3F65:qmtunnel:101:root@pam!root:'",
  "tunnel: -> sending command \"version\" to remote",
  "2026-11-18 07:02:13 starting migration of VM 7012 to node 'pve2-dr' (10.42.0.112)",
  "2026-11-18 07:02:13 found local disk 'ZFS-Pool:vm-7012-disk-0' (attached)",
  "2026-11-18 07:02:13 copying local disk images",
  "tunnel: -> sending command \"disk-import\" to remote",
  "full send of ZFS-Pool/vm-7012-disk-0@__migration__ estimated size is 1.2G",
]
// Lab 28/12, three local disks: the target gets its configuration and starts BEFORE the disks are copied.
const CROSS_LIVE = [
  "2026-12-28 16:30:32 starting migration of VM 16630 to node 'pve2-dr' (10.42.0.112)",
  "2026-12-28 16:30:32 found local disk 'ZFS-Pool:vm-16630-disk-1' (attached)",
  "2026-12-28 16:30:32 Allocating volume for drive 'scsi0' on remote storage 'ZFS-Pool'..",
  'tunnel: -> sending command "disk" to remote',
  'tunnel: -> sending command "config" to remote',
  'tunnel: -> sending command "start" to remote',
  '2026-12-28 16:30:35 starting storage migration',
  'mirror-scsi4: transferred 401.0 MiB of 3.0 GiB (13.05%) in 10s',
  '2026-12-28 16:32:35 starting online/live migration on unix:/run/qemu-server/16630.migrate',
  '2026-12-28 16:32:37 migration status: completed',
  'tunnel: -> sending command "unlock" to remote',
  'tunnel: -> sending command "quit" to remote',
]
const ABORTED_SCAN = [
  "starting migration of VM 104 to node 'pve2' (10.42.0.102)",
  "found local disk 'local:iso/debian-13.0-amd64-netinst.iso' (attached)",
  "can't migrate local disk 'local:iso/debian-13.0-amd64-netinst.iso': can't live migrate attached local disks without with-local-disks option",
  "ERROR: Problem found while scanning volumes - can't migrate VM - check log",
  "aborting phase 1 - cleanup resources",
  "ERROR: migration aborted (duration 00:00:01): Problem found while scanning volumes - can't migrate VM - check log",
  "TASK ERROR: migration aborted",
]

const states = (logs: string[], task: Parameters<typeof migrationStages>[1], taskType?: string) =>
  migrationStages(logs, task, taskType)?.map(s => `${s.id}:${s.state}`)

describe('migrationStages', () => {
  it('follows a live migration on shared storage: no disk step', () => {
    expect(states(LIVE_SHARED.slice(0, 3), 'running')).toEqual(['prepare:active', 'memory:pending', 'finalize:pending'])
    expect(states(LIVE_SHARED.slice(0, 7), 'running')).toEqual(['prepare:done', 'memory:active', 'finalize:pending'])
    expect(states(LIVE_SHARED.slice(0, 9), 'running')).toEqual(['prepare:done', 'memory:done', 'finalize:active'])
    expect(states(LIVE_SHARED, 'done')).toEqual(['prepare:done', 'memory:done', 'finalize:done'])
  })

  it('shows the disk copy before the memory transfer for a live migration with local disks', () => {
    expect(states(LIVE_LOCAL_DISK.slice(0, 4), 'running')).toEqual(['prepare:active', 'disks:pending', 'memory:pending', 'finalize:pending'])
    expect(states(LIVE_LOCAL_DISK, 'running')).toEqual(['prepare:done', 'disks:active', 'memory:pending', 'finalize:pending'])
  })

  it('keeps a restart-mode container to preparation and finalisation', () => {
    expect(states(CONTAINER_RESTART.slice(0, 1), 'running')).toEqual(['prepare:active', 'finalize:pending'])
    expect(states(CONTAINER_RESTART, 'done')).toEqual(['prepare:done', 'finalize:done'])
  })

  // Lab 09/12, restart-mode container to another cluster: the tunnel's "start"
  // command starts the container, it is no memory transfer.
  it('never shows a memory transfer for a container moved to another cluster', () => {
    const log = [
      "2026-12-09 13:55:00 shutdown CT 9956",
      "2026-12-09 13:55:02 starting migration of CT 9956 to node 'pve1-dr' (10.42.0.111)",
      "2026-12-09 13:55:02 found local volume 'ZFS-Pool:subvol-9956-disk-0' (in current VM config)",
      "full send of ZFS-Pool/subvol-9956-disk-0@__migration__ estimated size is 11.4M",
      "2026-12-09 13:55:04 start final cleanup",
      "2026-12-09 13:55:04 start container on target node",
      "tunnel: -> sending command \"start\" to remote",
      "2026-12-09 13:55:07 migration finished successfully (duration 00:00:08)",
    ]
    expect(states(log.slice(0, 7), 'running', 'vzmigrate')).toEqual(['prepare:done', 'disks:done', 'finalize:active'])
    expect(states(log, 'done', 'vzmigrate')).toEqual(['prepare:done', 'disks:done', 'finalize:done'])
  })

  it('reads an offline cross-cluster migration: disks, no memory', () => {
    expect(states(CROSS_OFFLINE_ZFS, 'running')).toEqual(['prepare:done', 'disks:active', 'finalize:pending'])
  })

  it('stays on the disk copy of a live cross-cluster migration, whose configuration is sent first', () => {
    expect(states(CROSS_LIVE.slice(0, 6), 'running')).toEqual(['prepare:done', 'disks:active', 'memory:pending', 'finalize:pending'])
    expect(states(CROSS_LIVE.slice(0, 8), 'running')).toEqual(['prepare:done', 'disks:active', 'memory:pending', 'finalize:pending'])
    expect(states(CROSS_LIVE.slice(0, 9), 'running')).toEqual(['prepare:done', 'disks:done', 'memory:active', 'finalize:pending'])
    expect(states(CROSS_LIVE, 'running')).toEqual(['prepare:done', 'disks:done', 'memory:done', 'finalize:active'])
  })

  it('leaves an interrupted cross-cluster migration on the disk copy: closing the tunnel is no finalisation', () => {
    const log = [...CROSS_LIVE.slice(0, 8), '2026-12-28 16:31:00 aborting phase 2 - cleanup resources', 'tunnel: -> sending command "stop" to remote', 'tunnel: -> sending command "quit" to remote']

    expect(states(log, 'failed')).toEqual(['prepare:done', 'disks:error', 'memory:pending', 'finalize:pending'])
  })

  it('recognises the disk lines older releases write', () => {
    expect(states(['drive-scsi4: transferred 131.8 GiB of 2.0 TiB (6.59%) in 3m 30s'], 'running')).toEqual(['prepare:done', 'disks:active', 'finalize:pending'])
  })

  it('marks the stage a failed migration stopped at', () => {
    expect(states(ABORTED_SCAN, 'failed')).toEqual(['prepare:error', 'disks:pending', 'finalize:pending'])
    expect(states(LIVE_SHARED.slice(0, 7), 'failed')).toEqual(['prepare:done', 'memory:error', 'finalize:pending'])
  })

  it('answers null when no sentence is recognised, so no timeline is drawn', () => {
    expect(migrationStages([], 'running')).toBeNull()
    expect(migrationStages(['trying to acquire lock...', ' OK', 'TASK OK'], 'done')).toBeNull()
  })

  it('still places a migration whose first lines were truncated', () => {
    expect(states(LIVE_SHARED.slice(6, 8), 'running')).toEqual(['prepare:done', 'memory:done', 'finalize:active'])
  })
})
