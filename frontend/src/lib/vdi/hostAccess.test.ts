/**
 * roadmap#285: what of a VM reaches its host beside its own disks, and would be
 * the same thing for its copy.
 */
import { describe, expect, it } from 'vitest'

import { reachesHost } from './hostAccess'

const args = (line: string) => reachesHost({ args: line })

describe('reachesHost', () => {
  it('not an ordinary VM', () => {
    expect(reachesHost({
      name: 'win', ostype: 'win11', agent: '1', cores: 4, scsi0: 'local-lvm:vm-100-disk-0,size=60G', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0',
      efidisk0: 'local-lvm:vm-100-disk-1,size=4M', ide2: 'isos:iso/virtio.iso,media=cdrom', serial0: 'socket', usb0: 'spice', vga: 'std', smbios1: 'uuid=1',
    })).toBe(false)
  })

  describe('args: only options known to open nothing', () => {
    it.each([
      [''], ['   '],
      ['-cpu host'], ['-cpu host,+vmx,hv_vendor_id=proxmox'], ['--cpu host'],
      ['-cpu host,kvm=off  -smbios type=1,manufacturer=Dell,serial=file32\t-global ICH9-LPC.disable_s3=1 -machine hpet=off,smm=on -M type=q35,accel=kvm -vga std -rtc base=localtime,clock=host -no-hpet'],
      ['-smbios type=0,date=12/01/2024'],
      ['-global virtio-net-pci.romfile='], ['-global kvm-pit.lost_tick_policy=discard'],
      ['-cpu "host,+vmx"'], [`-smbios 'type=1,product=Virtual Machine'`], ['-smbios type=1,product="Virtual Machine",version=2'],
    ])('passes: %s', line => expect(args(line)).toBe(false))

    it.each([
      // What our own migration of a VM from VMware writes: the live disks of its source.
      ['the disk of a migration, mounted', '-device virtio-scsi-pci,id=scsihw0 -drive file=/mnt/pxc/ds1/web/web.vmdk,format=vmdk,if=none,id=sshfs-disk0,cache=writeback,aio=threads,detect-zeroes=on -device scsi-hd,bus=scsihw0.0,scsi-id=0,lun=0,drive=sshfs-disk0,bootindex=0'],
      ['the disk of a migration, over SSH', '-drive file.driver=ssh,file.host=10.0.0.1,file.port=22,file.path=/vmfs/volumes/ds1/web/web-flat.vmdk,file.user=root,format=raw,if=none,id=sshfs-disk0,cache=writeback,aio=threads -device ide-hd,drive=sshfs-disk0,bus=ide.0,unit=0,bootindex=0'],
      ['the disk of a migration, over NBD', '-drive file.driver=nbd,file.path=/run/nbd0.sock,format=raw,if=none,id=sshfs-disk0'],
      ['9p', '-virtfs local,path=/srv/share,mount_tag=share,security_model=none'],
      ['9p by its parts', '-cpu host -fsdev local,id=fs0,path=/srv/share -device virtio-9p-pci,fsdev=fs0,mount_tag=share'],
      ['virtiofs by hand', '-chardev socket,id=c0,path=/run/share.sock -device vhost-user-fs-pci,chardev=c0,tag=share'],
      ['the folder of a USB device', '-device usb-mtp,rootdir=/srv/share,readonly=false'],
      ['an SMB server', '-netdev user,id=n0,smb=/srv/share'],
      ['an SMB server, in JSON', `-netdev '{"type":"user","id":"n0","smb":"/srv/share"}'`],
      ['a disk in JSON', `-blockdev '{"driver":"file","filename":"/srv/a.raw","node-name":"d0"}'`],
      ['a FAT drive', '-drive file=fat:rw:/srv/share,format=raw'],
      ['a disk by its short name', '-hda /srv/a.raw'],
      ['a disk without an option', '/srv/a.raw'],
      ['a disk after an option that takes no value', '-no-hpet a.raw'],
      ['a disk after a value', '-cpu host a.raw'],
      ['any device', '-device virtio-rng-pci'],
      ['a file of options', '-readconfig /etc/more.cfg'],
      ['a change to another option', '-set drive.d0.file=/srv/a.raw'],
      ['a table read from a file', '-smbios file=/srv/table.bin'],
      ['a table read from a file, further on', '-smbios type=11,path=/srv/table.bin'],
      ['memory shared by a file', '-machine q35,memory-backend=mem0'],
      ['memory shared by a file, by the short name', '-M memory-backend=mem0'],
      ['a machine that writes a file', '-machine dumpdtb=out.dtb'],
      ['a machine in JSON', `-machine '{"type":"q35"}'`],
      ['a ROM of the host', '-global virtio-net-pci.romfile=/srv/a.rom'],
      ['a device of the host by a default', '-global vfio-pci.host=0000:01:00.0'],
      ['a path where none is due', '-cpu /srv/a'],
      ['an option in quotes', '"-drive" file=/srv/a.raw'],
      ['an option cut by quotes', `-dr'iv'e file=/srv/a.raw`],
      ['a key cut by quotes', '-smbios fi"le"=/srv/table.bin'],
      ['upper case, which QEMU does not know', '-DRIVE file=/srv/a.raw'],
      ['upper case keys', '-smbios FILE=/srv/table.bin'],
      ['an unknown option', '-cpu host -something'],
      ['a value that is missing', '-cpu'],
      ['an option for a value', '-cpu -no-hpet'],
      ['a quote that does not end', '-cpu "host'],
      ['a backslash', '-cpu host\\ -drive'],
      ['a space that is not one', '-cpu host\u00a0-drive'],
    ])('refuses %s', (_what, line) => expect(args(line)).toBe(true))
  })

  it.each([
    ['virtiofs0', 'dirid=share,cache=auto', true],
    ['virtiofs9', 'share', true],
    ['hostpci0', '0000:01:00.0,pcie=1', true],
    ['hostpci0', 'host=0000:01:00', true],
    ['hostpci1', 'mapping=nvme', true],
    ['hostpci0', 'mapping=nvme,mdev=', true],
    ['hostpci0', 'mapping=xmdev=1', true],
    ['hostpci0', 'mapping=a40-vgpu,mdev=nvidia-63,pcie=1', false],
    ['hostpci15', '0000:01:00.0,mdev=nvidia-63', false],
    ['usb0', 'host=0951:1666', true],
    ['usb0', '0951:1666,usb3=1', true],
    ['usb1', 'host=1-2.3', true],
    ['usb0', 'mapping=key', true],
    ['usb0', 'spice,mapping=key', true],
    ['usb0', 'spice', false],
    ['usb0', 'host=spice,usb3=1', false],
    ['usb0', '', false],
    ['usb0', 'usb3=1', false],
    ['serial0', 'socket', false],
    ['serial0', '/dev/ttyS0', true],
    ['parallel0', '/dev/parport0', true],
    ['parallel0', 'socket', false],
    ['scsi1', '/dev/disk/by-id/ata-WDC_WD40,size=4T', true],
    ['virtio0', '/dev/sdb', true],
    ['sata2', 'file=/srv/a.raw,format=raw', true],
    ['ide1', 'cache=none,file=/dev/sdb', true],
    ['efidisk0', '/srv/efi.raw,efitype=4m', true],
    ['scsi1', 'nfs:100/vm-100-disk-0.qcow2,size=60G', false],
    // Only read, as an image is.
    ['ide2', '/dev/sr0,media=cdrom', false],
    ['ide2', 'cdrom,media=cdrom', false],
    ['unused0', '/dev/sdb', false],
  ])('%s: %s: %s', (key, value, reaches) => expect(reachesHost({ [key]: value })).toBe(reaches))
})
