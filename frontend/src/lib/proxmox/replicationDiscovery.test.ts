import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'

vi.mock('@/lib/rbac', () => ({ checkPermission: vi.fn(), PERMISSIONS: { CONNECTION_VIEW: 'connection.view' } }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))

import { checkPermission } from '@/lib/rbac'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import {
  classifyReplicationContainer, classifyReplicationDisk, classifyReplicationVM, discoverReplicableVMs, discoverReplicationStorages, replicationDiscovery,
} from './replicationDiscovery'

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(checkPermission).mockResolvedValue(null)
})

describe('replication discovery permissions and failures', () => {
  const ctx = { params: Promise.resolve({ id: 'conn' }) }

  it('checks connection.view before resolving the connection or reading PVE', async () => {
    const denied = new NextResponse(null, { status: 403 })
    vi.mocked(checkPermission).mockResolvedValue(denied)
    expect(await replicationDiscovery(ctx, vi.fn())).toBe(denied)
    expect(checkPermission).toHaveBeenCalledWith('connection.view', 'connection', 'conn')
    expect(getConnectionById).not.toHaveBeenCalled()
    expect(pveFetch).not.toHaveBeenCalled()
  })

  it('returns an error when storage discovery fails', async () => {
    vi.mocked(pveFetch).mockRejectedValue(new Error('offline'))
    const result = await replicationDiscovery(ctx, vi.fn())
    expect(result.status).toBe(500)
    expect(await result.json()).toEqual({ error: 'offline' })
  })

  it('handles missing PVE collections and non-Error failures', async () => {
    vi.mocked(pveFetch).mockResolvedValue(null)
    const result = await replicationDiscovery(ctx, ({ configs, resources }) => ({ configs, resources }))
    expect(await result.json()).toEqual({ configs: [], resources: [] })
    vi.mocked(getConnectionById).mockRejectedValue('connection unavailable')
    expect(await (await replicationDiscovery(ctx, vi.fn())).json()).toEqual({ error: 'connection unavailable' })
  })
})

describe('replication disk classification', () => {
  const storages = new Set(['local-zfs'])

  it.each([
    ['local-zfs:vm-1-disk-0', 'engine'],
    ['/dev/disk/by-id/drive,replicate=0', 'optout'],
    ['none,media=cdrom', 'cdrom'],
    ['local:vm-1-disk-0', 'other'],
    ['/dev/sdb', 'unsupported'],
  ])('classifies %s as %s', (line, kind) => {
    expect(classifyReplicationDisk(line, storages)).toBe(kind)
  })

  it('counts all six device families and sums fractional sizes, including EFI and TPM', () => {
    expect(classifyReplicationVM({
      scsi0: 'local-zfs:a,size=1T', virtio0: 'local-zfs:b,size=1.5G',
      sata0: 'local-zfs:c,size=512M', ide0: 'local-zfs:d,size=1G',
      efidisk0: 'local-zfs:e,size=4M', tpmstate0: 'local-zfs:f,size=4M',
      unused0: 'other:g,size=1T', scsi1: 'other:h,replicate=0,size=1T', ide1: 'none,media=cdrom',
    }, storages)).toEqual({ diskGb: 1027, mixed: false, unsupported: false })
  })

  it('retains engine disks without known sizes and flags other storage and passthrough', () => {
    expect(classifyReplicationVM({ scsi0: 'local-zfs:a', scsi1: 'other:b', scsi2: '/dev/sda' }, storages))
      .toEqual({ diskGb: 0, mixed: true, unsupported: true })
    expect(classifyReplicationVM({ efidisk0: 'local-zfs:a,size=1024K' }, storages)?.diskGb).toBe(0)
    expect(classifyReplicationVM({ scsi0: 'local-zfs:a,size=bad' }, storages)?.diskGb).toBe(0)
    expect(classifyReplicationVM({ scsi0: 'other:b' }, storages)).toBeNull()
  })
})

it('does not advertise a configured ZFS pool without eligible node resources', () => {
  expect(discoverReplicationStorages([{ storage: 'local-zfs', type: 'zfspool', content: 'images', nodes: 'pve2' }], [
    { storage: 'local-zfs', type: 'storage', plugintype: 'zfspool', node: 'pve1' },
  ])).toEqual({ engines: [], rbd: [], zfs: [] })
})

// Containers follow the orchestrator's rules (roadmap#9): rootfs is always
// replicated, a mount point with backup=0 or replicate=0 is left out, and a
// bind mount, a device mount or a device passthrough makes the container
// unreplicable whatever its options say.
describe('container classification', () => {
  const storages = new Set(['pool'])

  it('sums rootfs and the mount points on the engine storage, skipping opted-out ones', () => {
    expect(classifyReplicationContainer({
      rootfs: 'pool:subvol-200-disk-0,size=8G',
      mp0: 'pool:subvol-200-disk-1,mp=/data,size=2G',
      mp1: 'other:vm-200-disk-2,mp=/scratch,backup=0,size=100G',
      mp2: 'other:vm-200-disk-3,mp=/cache,replicate=0,size=50G',
      hostname: 'ct-200', memory: 512,
    }, storages)).toEqual({ diskGb: 10, mixed: false, unsupported: false })
  })

  it('always replicates rootfs, even when it carries backup=0 or replicate=0', () => {
    expect(classifyReplicationContainer({ rootfs: 'pool:subvol-1-disk-0,backup=0,replicate=0,size=4G' }, storages))
      .toEqual({ diskGb: 4, mixed: false, unsupported: false })
  })

  it.each([
    ['a bind mount', { mp0: '/srv/data,mp=/data' }, 'bindMount'],
    ['a bind mount spelled with volume=', { mp0: 'volume=/srv/data,mp=/data' }, 'bindMount'],
    ['a bind mount left out with backup=0', { mp0: '/srv/data,mp=/data,backup=0' }, 'bindMount'],
    ['a device mount', { mp0: '/dev/sdb1,mp=/mnt/disk' }, 'deviceMount'],
    ['a device passthrough', { dev0: '/dev/ttyUSB0,mode=0660' }, 'devicePassthrough'],
    ['a mount point on another storage', { mp0: 'other:vm-1-disk-1,mp=/data,size=1G' }, 'disk'],
  ])('refuses a container with %s', (_label, extra, reason) => {
    expect(classifyReplicationContainer({ rootfs: 'pool:subvol-1-disk-0,size=4G', ...extra }, storages))
      .toEqual({ diskGb: 4, mixed: false, unsupported: true, unsupportedReason: reason })
  })

  it('refuses a container whose rootfs sits outside the engine storage', () => {
    expect(classifyReplicationContainer({ rootfs: 'other:subvol-1-disk-0,size=4G', mp0: 'pool:subvol-1-disk-1,mp=/data,size=1G' }, storages))
      .toEqual({ diskGb: 1, mixed: false, unsupported: true, unsupportedReason: 'disk' })
  })

  it('names a mount problem before a volume on another storage', () => {
    expect(classifyReplicationContainer({ rootfs: 'other:subvol-1-disk-0,size=4G', mp0: 'pool:subvol-1-disk-1,size=1G', mp1: '/srv,mp=/srv' }, storages))
      .toMatchObject({ unsupported: true, unsupportedReason: 'bindMount' })
  })

  it('leaves out a container with nothing on the engine storage', () => {
    expect(classifyReplicationContainer({ rootfs: 'other:subvol-1-disk-0,size=4G' }, storages)).toBeNull()
  })
})

describe('replicable guest discovery', () => {
  it('reads a container config under /lxc/ and returns it typed, next to the VMs', async () => {
    vi.mocked(pveFetch).mockImplementation(async (_conn, path) => {
      if (path === '/nodes/n1/qemu/100/config') return { scsi0: 'pool:vm-100-disk-0,size=2G' }
      if (path === '/nodes/n1/lxc/200/config') return { rootfs: 'pool:subvol-200-disk-0,size=8G', mp0: 'pool:subvol-200-disk-1,mp=/data,size=2G', mp1: 'other:x,mp=/x,backup=0' }
      if (path === '/nodes/n2/lxc/201/config') return { rootfs: 'pool:subvol-201-disk-0,size=1G', mp0: '/srv/r9bind,mp=/bind' }
      throw new Error(`unexpected ${path}`)
    })
    const result = await discoverReplicableVMs({
      conn: {} as never,
      configs: [{ storage: 'pool', type: 'rbd' }],
      resources: [
        { type: 'qemu', node: 'n1', vmid: 100 },
        { type: 'lxc', node: 'n1', vmid: 200 },
        { type: 'lxc', node: 'n2', vmid: 201 },
        { type: 'lxc', node: 'n1', vmid: 202, template: 1 },
        { type: 'storage', node: 'n1' },
      ],
    }, 'rbd')

    expect(result).toEqual([
      { vmid: 100, node: 'n1', type: 'qemu', diskGb: 2, mixed: false, unsupported: false },
      { vmid: 200, node: 'n1', type: 'lxc', diskGb: 10, mixed: false, unsupported: false },
      { vmid: 201, node: 'n2', type: 'lxc', diskGb: 1, mixed: false, unsupported: true, unsupportedReason: 'bindMount' },
    ])
    expect(vi.mocked(pveFetch).mock.calls.map(call => call[1])).not.toContain('/nodes/n1/lxc/202/config')
  })
})
