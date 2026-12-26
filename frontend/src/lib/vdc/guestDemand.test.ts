import { describe, expect, it } from 'vitest'

import { computeDemand, copiedDiskDemand, diskDemand, GuestDemandError } from './guestDemand'

describe('computeDemand', () => {
  it('counts sockets times cores and the RAM, with the PVE defaults', () => {
    expect(computeDemand('qemu', { cores: 4, sockets: '2', memory: '8192' })).toEqual({ vcpus: 8, ramMb: 8192 })
    expect(computeDemand('qemu', {})).toEqual({ vcpus: 1, ramMb: 512 })
    expect(computeDemand('qemu', { cores: '', memory: null })).toEqual({ vcpus: 1, ramMb: 512 })
  })

  it('reads the RAM in every form PVE accepts', () => {
    expect(computeDemand('qemu', { memory: 'current=65536' }).ramMb).toBe(65536)
    expect(computeDemand('qemu', { memory: '65536' }).ramMb).toBe(65536)
  })

  it('counts the vCPUs online when the config names them', () => {
    expect(computeDemand('qemu', { cores: 8, sockets: 1, vcpus: 2 }).vcpus).toBe(2)
    expect(computeDemand('qemu', { cores: 8, vcpus: 0 }).vcpus).toBe(8)
  })

  it('a container without cores has no known vCPU count', () => {
    expect(computeDemand('lxc', { memory: 1024 })).toEqual({ vcpus: null, ramMb: 1024 })
    expect(computeDemand('lxc', { cores: 2, sockets: 9 })).toEqual({ vcpus: 2, ramMb: 512 })
  })

  it.each([
    { memory: 'balloon=1' }, { memory: 'current=abc' }, { memory: {} }, { memory: -1 }, { memory: '1.5' }, { memory: [65536] },
    { cores: 'cores=4' }, { cores: [4] }, { cores: '4x' }, { cores: 1.5 }, { cores: '+4' }, { sockets: '-1' }, { vcpus: 'all' },
  ])('refuses a value it cannot count: %j', (config) => {
    expect(() => computeDemand('qemu', config)).toThrow(GuestDemandError)
  })
})

describe('diskDemand', () => {
  it('sums the disks of a VM per storage, optical drives and detached volumes apart', () => {
    expect(diskDemand('qemu', {
      scsi0: 'gold:vm-111-disk-0,size=32G', scsi1: 'silver:vm-111-disk-1,size=10G', efidisk0: 'gold:vm-111-disk-2,size=4M',
      sata1: 'gold:vm-111-disk-3,backup=0,size=99G', ide2: 'local:iso/a.iso,media=cdrom,size=1G', unused0: 'gold:vm-111-disk-9', cores: '4',
    })).toEqual({ totalMb: 43012, byStorage: { gold: 32772, silver: 10240 } })
  })

  it('counts every disk on the target storage when one is named', () => {
    expect(diskDemand('lxc', { rootfs: 'a:vm-1-disk-0,size=8G', mp0: 'b:vm-1-disk-1,mp=/d,backup=0,size=2G' }, 'gold'))
      .toEqual({ totalMb: 10240, byStorage: { gold: 10240 } })
  })
})

describe('copiedDiskDemand', () => {
  const now = { scsi0: 'a:vm-1-disk-0,size=8G', scsi1: 'b:vm-1-disk-1,size=20G' }

  it('takes each disk at the larger of the sizes it has in the configurations', () => {
    expect(copiedDiskDemand('qemu', [{ scsi0: 'a:vm-1-disk-0,size=10G' }, now]))
      .toEqual({ totalMb: 30 * 1024, byStorage: { a: 10 * 1024, b: 20 * 1024 } })
  })

  it('counts each storage at the most one configuration puts on it', () => {
    // scsi1 waits to be replaced by a larger volume of another storage.
    expect(copiedDiskDemand('qemu', [{ ...now, scsi1: 'c:vm-1-disk-2,size=21G' }, now]))
      .toEqual({ totalMb: 29 * 1024, byStorage: { a: 8 * 1024, b: 20 * 1024, c: 21 * 1024 } })
  })

  it('puts every disk on the target storage when one is named', () => {
    expect(copiedDiskDemand('qemu', [now], 'gold')).toEqual({ totalMb: 28 * 1024, byStorage: { gold: 28 * 1024 } })
  })

  it('counts what the usage of the copy will show: no ISO, no detached volume, no bind mount', () => {
    expect(copiedDiskDemand('qemu', [{ ...now, ide2: 'local:iso/x.iso,media=cdrom,size=3G', unused0: 'a:vm-1-disk-9' }]).totalMb).toBe(28 * 1024)
    expect(copiedDiskDemand('lxc', [{ rootfs: 'a:vm-1-disk-0,size=8G', mp0: '/srv,mp=/srv' }])).toEqual({ totalMb: 8 * 1024, byStorage: { a: 8 * 1024 } })
    expect(copiedDiskDemand('qemu', [{}], 'gold')).toEqual({ totalMb: 0, byStorage: {} })
  })
})
