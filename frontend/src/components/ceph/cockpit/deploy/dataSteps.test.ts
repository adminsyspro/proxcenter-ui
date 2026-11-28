import { describe, expect, it } from 'vitest'

import { defaultDbDevice } from './dataSteps'

/* ui#1450: the disk offered when the DB device box of the OSD step is ticked. */

const disk = (devpath: string, type = 'hdd') => ({ devpath, sizeBytes: 10737418240, model: 'M', serial: devpath, type, wearout: 'N/A' })
const ready = (disks: ReturnType<typeof disk>[], journal: ReturnType<typeof disk>[] = []) => ({ state: 'ready' as const, disks, journal, ssh: 'ok' as const })

describe('defaultDbDevice', () => {
  it('offers the last disk when none is known to be faster, PVE reading a virtual disk as unknown', () => {
    expect(defaultDbDevice(ready([disk('/dev/sdb', 'unknown'), disk('/dev/sdc', 'unknown')]))).toBe('/dev/sdc')
  })

  it('offers a solid-state disk among hard disks', () => {
    expect(defaultDbDevice(ready([disk('/dev/sdb'), disk('/dev/nvme0n1', 'nvme'), disk('/dev/sdc')]))).toBe('/dev/nvme0n1')
    expect(defaultDbDevice(ready([disk('/dev/sda', 'ssd'), disk('/dev/sdb')]))).toBe('/dev/sda')
  })

  it('offers first a disk already holding the DB of other OSDs', () => {
    expect(defaultDbDevice(ready([disk('/dev/sdb'), disk('/dev/sdc', 'ssd')], [disk('/dev/nvme0n1', 'nvme')]))).toBe('/dev/nvme0n1')
  })

  it('offers nothing while the disks are read', () => {
    expect(defaultDbDevice({ state: 'loading' })).toBe('')
  })
})
