/** roadmap#285: what a template build reads and writes in the config of its copy. */
import { describe, expect, it } from 'vitest'

import { agentEnabled, allDisksAreBase, cloudDriveChanged, copyNotes, cutCards, hasCloudDrive, hasForeignDisk, isBuildCopy, restoreCards, windowsRefusal } from './templateBuildCopy'

const BUILD = { id: '7b0c2a9e-0000-4000-8000-000000000001', name: 'win-tpl' }

describe('windowsRefusal', () => {
  const ready = (edition: string, build: number, over = {}) => ({ status: 'ready' as const, edition, build, domainJoined: false, bitlocker: false, ...over })

  it.each([
    ['Professional', 10239, 'build_unsupported_windows'],
    ['Professional', 10240, null],
    ['EnterpriseS', 14393, null],
    ['Enterprise', 26100, null],
    ['ServerStandard', 14393, 'build_unsupported_windows'],
    ['ServerStandard', 17762, 'build_unsupported_windows'],
    ['ServerStandard', 17763, null],
    ['ServerDatacenterEval', 26100, null],
    ['ServerDatacenter', 9600, 'build_unsupported_windows'],
    ['Core', 26100, 'build_home_edition'],
    ['CoreSingleLanguage', 19045, 'build_home_edition'],
    ['CoreCountrySpecific', 22631, 'build_home_edition'],
  ])('%s, build %i: %s', (edition, build, code) => {
    expect(windowsRefusal(ready(edition, build))).toBe(code)
  })

  it('refuses a member of a domain and an encrypted disk', () => {
    expect(windowsRefusal(ready('Professional', 26100, { domainJoined: true }))).toBe('build_domain_joined')
    expect(windowsRefusal(ready('Professional', 26100, { bitlocker: true }))).toBe('build_bitlocker')
  })
})

describe('the notes of the copy', () => {
  it('mark the copy as the one of this build, whatever the notes of the source', () => {
    const notes = copyNotes(BUILD.id, 'Office 2024\nowner: IT\n')
    expect(notes).toContain('Office 2024\nowner: IT')
    expect(isBuildCopy({ name: 'win-tpl', description: `${notes}\n` }, BUILD)).toBe(true)
  })

  it('do not take over the marks of an earlier build, which its template and their clones carry', () => {
    const earlier = `${copyNotes('another-build', 'Office')}\nproxcenter-vdi-links: restored\n`
    const notes = copyNotes(BUILD.id, earlier)
    expect(notes).not.toContain('another-build')
    expect(notes).not.toContain('restored')
    expect(notes).toContain('Office')
  })

  it.each([[' '], ['\t'], ['\u00a0'], ['  \t ']])('nor a line of ours that the source wrote behind a blank (%j), wherever it is', blank => {
    const lines = ['proxcenter-vdi-links: net0=0', 'proxcenter-vdi-cloud-drive: no', `proxcenter-vdi-build: ${BUILD.id}`]
    for (const line of lines) {
      for (const source of [`${blank}${line}`, `${blank}${line}\nOffice`, `Office\n${blank}${line}\r\nowner: IT`]) {
        const notes = copyNotes('this-one', source)
        expect(notes).not.toContain(line)
        expect(notes.includes('Office')).toBe(source.includes('Office'))
        expect(restoreCards({ name: 'win-tpl', description: notes, net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0' })).toBeNull()
        expect(isBuildCopy({ name: 'win-tpl', description: notes }, BUILD)).toBe(false)
      }
    }
  })

  it('no mark, the mark of another build, one that only starts the same, or another name: not ours', () => {
    const description = copyNotes(BUILD.id, undefined)
    expect(isBuildCopy({ name: 'win-tpl' }, BUILD)).toBe(false)
    expect(isBuildCopy({ name: 'win-tpl', description: copyNotes('x', undefined) }, BUILD)).toBe(false)
    expect(isBuildCopy({ name: 'win-tpl', description: `${description}0` }, BUILD)).toBe(false)
    expect(isBuildCopy({ name: 'renamed', description }, BUILD)).toBe(false)
  })
})

describe('the network cards of the copy', () => {
  const NETS = {
    net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,mtu=1400,queues=4,rate=100,tag=42',
    net1: 'e1000=BC:24:11:AA:BB:CD,bridge=vnet1,link_down=1',
    net2: 'virtio=BC:24:11:AA:BB:CE,bridge=vmbr1,link_down=0,trunks=10;20',
    net10: 'virtio=BC:24:11:AA:BB:CF,bridge=vmbr0',
  }
  const config = { name: 'win-tpl', description: `${copyNotes(BUILD.id, 'notes')}\n`, digest: 'd1', ...NETS }
  /** As Proxmox applies a change: the options of a card in the order of their names. */
  const apply = (c: Record<string, unknown>, params: Record<string, string>) => {
    const { digest: _d, delete: gone, ...set } = params
    const next: Record<string, unknown> = { ...c, ...set }
    for (const k of gone?.split(',') ?? []) delete next[k]
    for (const k of Object.keys(next)) if (/^net\d+$/.test(k)) { const [head, ...rest] = String(next[k]).split(','); next[k] = [head, ...rest.sort()].join(',') }
    return next
  }

  it('are all cut, with nothing else changed, and restored exactly', () => {
    const cut = cutCards(config)!
    expect(cut.digest).toBe('d1')
    const after = apply(config, cut)
    expect(after.net0).toBe('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,link_down=1,mtu=1400,queues=4,rate=100,tag=42')
    for (const k of Object.keys(NETS)) expect(after[k]).toContain('link_down=1')
    expect(cutCards(after)).toBeNull()
    expect(isBuildCopy(after, BUILD)).toBe(true)

    const restored = apply(after, restoreCards(after) as Record<string, string>)
    expect(restored).toMatchObject(NETS)
    expect(restoreCards(restored)).toBe('restored')
    expect(isBuildCopy(restored, BUILD)).toBe(true)
  })

  it('a card added or plugged back later is cut again, and the first values stay the ones to restore', () => {
    const after = apply(config, cutCards(config)!)
    const touched = { ...after, net0: NETS.net0, net3: 'virtio=BC:24:11:AA:BB:D0,bridge=vmbr0' }
    const again = apply(touched, cutCards(touched)!)
    expect(cutCards(again)).toBeNull()
    expect(apply(again, restoreCards(again) as Record<string, string>)).toMatchObject({ ...NETS, net3: 'virtio=BC:24:11:AA:BB:D0,bridge=vmbr0' })
  })

  it('a machine without a card is cut too: what was restored must be known', () => {
    const bare = { name: 'win-tpl', description: copyNotes(BUILD.id, undefined), digest: 'd' }
    const after = apply(bare, cutCards(bare)!)
    expect(cutCards(after)).toBeNull()
    expect(restoreCards(apply(after, restoreCards(after) as Record<string, string>))).toBe('restored')
  })

  it('does not start with its node, and can be destroyed', () => {
    expect(cutCards({ ...config, onboot: 1, protection: 1 })?.delete).toBe('onboot,protection')
    expect(cutCards({ ...config, onboot: 0 })).not.toHaveProperty('delete')
  })

  it('cannot be restored when nothing says what they were', () => {
    expect(restoreCards({ ...config })).toBeNull()
  })
})

it('agentEnabled reads both forms of the option', () => {
  for (const on of [1, '1', 'enabled=1', '1,fstrim_cloned_disks=1', 'fstrim_cloned_disks=1,enabled=1']) expect(agentEnabled(on)).toBe(true)
  for (const off of [undefined, 0, '0', 'enabled=0,type=virtio', '0,type=isa', 'type=virtio']) expect(agentEnabled(off)).toBe(false)
})

it('allDisksAreBase wants every disk converted, the TPM and EFI ones too, and ignores the CD drives', () => {
  const disks = { scsi0: 'local-lvm:base-900-disk-0,size=60G', efidisk0: 'local-lvm:base-900-disk-1,size=4M', ide2: 'isos:iso/virtio.iso,media=cdrom', ide3: 'none,media=cdrom', sata0: 'nfs:900/base-900-disk-2.qcow2' }
  expect(allDisksAreBase(disks)).toBe(true)
  expect(allDisksAreBase({ ...disks, tpmstate0: 'local-lvm:vm-900-disk-3,size=4M' })).toBe(false)
})

describe('hasCloudDrive', () => {
  it.each([
    [{ ide2: 'local-lvm:vm-900-cloudinit,media=cdrom,size=4M' }],
    [{ scsi1: 'nfs:900/vm-900-cloudinit.qcow2,media=cdrom' }],
    [{ sata5: 'ceph:vm-900-cloudinit,media=cdrom' }],
    [{ ide0: 'none,media=cdrom', ide3: 'local-zfs:vm-900-cloudinit,media=cdrom' }],
  ])('%j: yes', config => { expect(hasCloudDrive(config)).toBe(true) })

  it.each([
    [{}],
    [{ scsi0: 'local-lvm:vm-900-disk-0,size=60G', ide2: 'isos:iso/debian-13.iso,media=cdrom' }],
    [{ ide2: 'isos:iso/cloudinit.iso,media=cdrom' }],
    // Taken out of its slot, or only spoken of.
    [{ unused0: 'local-lvm:vm-900-cloudinit' }],
    [{ description: 'local-lvm:vm-900-cloudinit', ciuser: 'debian', ipconfig0: 'ip=dhcp' }],
  ])('%j: no', config => { expect(hasCloudDrive(config)).toBe(false) })
})

describe('cloudDriveChanged', () => {
  const CLOUD = { ide2: 'local-lvm:vm-900-cloudinit,media=cdrom' }
  const cut = (config: Record<string, unknown>) => ({ ...config, ...cutCards({ description: copyNotes(BUILD.id, 'proxcenter-vdi-cloud-drive: no'), ...config }) })

  it('compares with what the copy had when it was cut, also once its cards are restored', () => {
    const [having, without] = [cut(CLOUD), cut({})]
    for (const config of [having, without]) {
      expect(cloudDriveChanged(config)).toBe(false)
      expect(cutCards(config)).toBeNull()
    }
    const { ide2: _, ...lost } = having as Record<string, unknown>
    for (const config of [lost, { ...without, ...CLOUD }]) {
      expect(cloudDriveChanged(config)).toBe(true)
      // Never written again with what it has by now.
      expect(cutCards(config)).toBeNull()
      expect(cloudDriveChanged({ ...config, ...(restoreCards(config) as Record<string, string>) })).toBe(true)
    }
  })

  it('says nothing of a copy cut by an older version, which is noted at the next look', () => {
    const { description, ...rest } = cut(CLOUD) as Record<string, unknown>
    const old = { ...rest, description: String(description).replace(/^proxcenter-vdi-cloud-drive.*$/m, '') }
    expect(cloudDriveChanged(old)).toBe(false)
    expect(cutCards(old)?.description).toMatch(/^proxcenter-vdi-cloud-drive: yes$/m)
  })
})

describe('hasForeignDisk', () => {
  it.each([
    ['LVM-thin, with its EFI, TPM and cloud-init drives', { scsi0: 'local-lvm:vm-500-disk-0,size=60G', efidisk0: 'local-lvm:vm-500-disk-1,size=4M', tpmstate0: 'local-lvm:vm-500-disk-2,size=4M', ide2: 'local-lvm:vm-500-cloudinit,media=cdrom' }],
    ['a directory', { virtio0: 'nfs:500/vm-500-disk-0.qcow2,size=60G', sata1: 'nfs:500/vm-500-cloudinit.qcow2,media=cdrom' }],
    ['Ceph', { scsi0: 'rbd:vm-500-disk-0,size=60G', efidisk0: 'rbd:vm-500-disk-1' }],
    ['a copy that is a template by now', { scsi0: 'local-lvm:base-500-disk-0', virtio1: 'nfs:500/base-500-disk-1.qcow2' }],
    ['an image that everybody reads, an empty drive', { ide2: 'isos:iso/virtio.iso,media=cdrom', ide0: 'none,media=cdrom', scsi0: 'rbd:vm-500-disk-0' }],
    ['a storage whose names have no owner', { scsi0: 'san:0.0.1.scsi-36001405' }],
    ['no disk', { net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', unused0: 'local-lvm:vm-100-disk-0' }],
  ])('%s: its own', (_what, config) => { expect(hasForeignDisk(config, 500)).toBe(false) })

  it.each([
    [{ scsi1: 'local-lvm:vm-100-disk-0,size=60G' }],
    [{ virtio0: 'nfs:100/vm-100-disk-0.qcow2' }],
    [{ sata0: 'rbd:base-100-disk-0' }],
    [{ efidisk0: 'local-lvm:vm-100-disk-1' }],
    [{ tpmstate0: 'local-lvm:vm-5000-disk-2' }],
    // A full clone has no part of another disk.
    [{ scsi0: 'local-lvm:base-100-disk-0/vm-500-disk-0' }],
  ])('%j: of another VM', config => { expect(hasForeignDisk(config, 500)).toBe(true) })
})
