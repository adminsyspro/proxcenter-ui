import { describe, expect, it } from 'vitest'

import { tenantGuestParamError } from './guestParams'

const create = (type: 'qemu' | 'lxc', body: Record<string, unknown>) => tenantGuestParamError(type, body, { create: true })

describe('tenantGuestParamError', () => {
  it('accepts what the creation dialogs and the public API send', () => {
    expect(create('qemu', {
      vmid: 101, name: 'web', ostype: 'l26', sockets: 1, cores: 2, memory: 2048, balloon: 1024, scsihw: 'virtio-scsi-single', agent: 'enabled=1',
      onboot: 1, startup: 'order=1', cpu: 'host', cpuunits: 100, cpulimit: 2, numa: 1, bios: 'ovmf', machine: 'q35', vga: 'std', pool: 'p', tags: 'a;b',
      scsi0: 'ceph:32', efidisk0: 'ceph:1', tpmstate0: 'ceph:1', ide2: 'iso:iso/a.iso,media=cdrom', net0: 'virtio,bridge=v1', ipconfig0: 'ip=dhcp',
      ciuser: 'ops', sshkeys: 'ssh-ed25519 AAAA', serial0: 'socket', usb0: 'spice', rng0: 'source=/dev/urandom', start: 1,
    })).toBeNull()
    expect(create('lxc', {
      vmid: 102, hostname: 'ct', cores: 1, memory: 512, swap: 512, unprivileged: 1, onboot: 1, rootfs: 'ceph:8', mp0: 'ceph:8,mp=/data,backup=1',
      ostemplate: 'lib:vztmpl/debian.tar.zst', cpulimit: 1, cpuunits: 100, features: 'nesting=1', net0: 'name=eth0,bridge=v1', nameserver: '1.1.1.1',
      searchdomain: 'lan', password: 'x', 'ssh-public-keys': 'ssh-ed25519 AAAA', pool: 'p', tags: 'a', description: 'd', start: 1,
    })).toBeNull()
  })

  it.each([
    ['qemu', 'args'], ['qemu', 'hookscript'], ['qemu', 'virtiofs0'], ['qemu', 'parallel0'], ['qemu', 'affinity'], ['qemu', 'import-working-storage'],
    ['lxc', 'hookscript'], ['lxc', 'dev0'], ['lxc', 'cicustom'],
  ] as const)('refuses the %s option %s on creation', (type, key) => {
    expect(create(type, { vmid: 101, [key]: 'x' })).toMatchObject({ status: 403, error: expect.stringContaining(`${key}: `) })
  })

  it.each([
    { serial0: '/dev/ttyS0' }, { usb0: 'host=1-2' }, { usb0: '1234:5678' }, { hostpci0: '0000:01:00.0' }, { hostpci0: 'host=01:00.0,mapping=x' }, { usb0: 'mapping=key' }, { usb0: 'mapping=key,usb3=1' }, { hostpci0: 'mapping=nic' }, { args: '-S' },
  ])('refuses a device or an argument of the host on creation and on update: %j', (body) => {
    expect(create('qemu', body)).not.toBeNull()
    expect(tenantGuestParamError('qemu', body)).not.toBeNull()
  })

  it('leaves a line the guest already carries, and an emptied one', () => {
    expect(tenantGuestParamError('qemu', { usb0: 'host=1-2', args: '-S' }, { currentConfig: { usb0: 'host=1-2', args: '-S' } })).toBeNull()
    expect(tenantGuestParamError('qemu', { usb0: 'mapping=key', hostpci0: 'mapping=nic' }, { currentConfig: { usb0: 'mapping=key', hostpci0: 'mapping=nic' } })).toBeNull()
    expect(tenantGuestParamError('qemu', { usb0: 'host=1-3' }, { currentConfig: { usb0: 'host=1-2' } })).not.toBeNull()
    expect(create('qemu', { args: null, hookscript: undefined })).toBeNull()
  })

  it('refuses a value that is not a single one', () => {
    expect(create('qemu', { net0: ['virtio,bridge=v1'] })).toMatchObject({ status: 400, error: expect.stringContaining('net0: ') })
    expect(create('lxc', { rootfs: { file: 'x' } })).toMatchObject({ status: 400, error: expect.stringContaining('rootfs: ') })
  })
})
