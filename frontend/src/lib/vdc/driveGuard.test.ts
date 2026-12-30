/**
 * Unit tests for the shared `enforceTenantDrives` guard (Task 8). Mocks
 * `@/lib/tenant/infraScope` so the three infra kinds (provider, msp, iaas)
 * can be exercised without a database. Test names match the brief's exact
 * cases (Step 2).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTenantInfrastructureScopeMock = vi.fn<(...args: any[]) => Promise<any>>()
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: (...a: any[]) => getTenantInfrastructureScopeMock(...a),
}))

// enforceTenantDrives only asks PVE for the size of the existing volumes a
// line names.
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: any[]) => pveFetchMock(...a) }))

// CD-ROM ownership on ISO libraries (#894) resolves tenant slugs through
// loadTenantSlugs (prisma.tenant.findMany); the caller `t1` is `acme`.
const tenantFindManyMock = vi.fn<(...args: any[]) => Promise<any>>()
vi.mock('@/lib/db/prisma', () => ({
  prisma: { tenant: { findMany: (...a: any[]) => tenantFindManyMock(...a), findUnique: vi.fn() } },
}))

import { DriveScopeError, enforceTenantDrives, meterImportRefs, restampGuestDrives } from './driveGuard'

const conn = { id: 'conn-1' } as unknown as Parameters<typeof enforceTenantDrives>[0]['conn']

const gold = { policyId: 'p-gold', name: 'Gold', iopsRd: 5000, iopsWr: 4000, mbpsRd: 500, mbpsWr: null }

function iaasScope(storages: string[], policies: Record<string, typeof gold> = {}) {
  return {
    kind: 'iaas',
    vdcScope: {
      storagesByConnection: new Map([['conn-1', new Set(storages)]]),
      storagePoliciesByConnection: new Map([['conn-1', new Map(Object.entries(policies))]]),
    },
  }
}

beforeEach(() => {
  getTenantInfrastructureScopeMock.mockReset()
  pveFetchMock.mockReset()
  tenantFindManyMock.mockReset().mockResolvedValue([{ id: 't1', slug: 'acme' }, { id: 't2', slug: 'other' }])
})

describe('enforceTenantDrives', () => {
  it("kind 'provider': returns null, body untouched (even a tenant mbps=)", async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    const body = { scsi0: 'local-lvm:32,mbps=9999' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toBeNull()
    expect(body.scsi0).toBe('local-lvm:32,mbps=9999')
  })

  it("kind 'msp': returns null, body untouched", async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'msp', connectionIds: new Set(['conn-1']) })
    const body = { scsi0: 'local-lvm:32,mbps=9999' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toBeNull()
    expect(body.scsi0).toBe('local-lvm:32,mbps=9999')
  })

  it('iaas: an out-of-scope storage throws DriveScopeError naming it', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    const body = { scsi0: 'local-lvm:32' }
    await expect(
      enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body }),
    ).rejects.toThrow(DriveScopeError)
    await expect(
      enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body }),
    ).rejects.toThrow(/local-lvm/)
  })

  it('iaas: a policied storage is stamped and metered', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasScope(['ceph-nvme', 'ceph-hdd'], { 'ceph-nvme': gold }),
    )
    const body = { scsi0: 'ceph-nvme:32,iops_rd=99999' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(body.scsi0).toBe('ceph-nvme:32,iops_rd=5000,iops_wr=4000,mbps_rd=500')
    expect(result).toEqual({ addStorageMbByStorage: { 'ceph-nvme': 32768 }, totalAddMb: 32768, importRefs: [] })
  })

  it('iaas: an in-scope volume reference without a policy is left intact, zero metering', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    pveFetchMock.mockResolvedValue({ size: 32 * 1024 ** 3 })
    const body = { scsi1: 'ceph-hdd:vm-100-disk-2,size=32G' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(body.scsi1).toBe('ceph-hdd:vm-100-disk-2,size=32G')
    expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0, importRefs: [], bindDigest: true })
  })

  it('iaas lxc: mp0 storage is validated but never stamped (LXC has no QoS keys), and metered', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const body = { mp0: 'ceph-nvme:8,mp=/data' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'lxc', body })
    expect(body.mp0).toBe('ceph-nvme:8,mp=/data')
    expect(result).toEqual({ addStorageMbByStorage: { 'ceph-nvme': 8192 }, totalAddMb: 8192, importRefs: [] })
  })

  it('iaas: efidisk0 is validated and metered but never stamped (aux disk, not a data disk key)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const body = { efidisk0: 'ceph-nvme:1,efitype=4m' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(body.efidisk0).toBe('ceph-nvme:1,efitype=4m')
    expect(result).toEqual({ addStorageMbByStorage: { 'ceph-nvme': 1024 }, totalAddMb: 1024, importRefs: [] })
  })

  it('iaas: vmstatestorage must name a storage of the vDC (roadmap#201)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    await expect(enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { vmstatestorage: 'other' } }))
      .rejects.toThrow('vmstatestorage: this storage is not part of your vDC.')
    await expect(enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { vmstatestorage: 'gold' } })).resolves.not.toBeNull()
    // Emptied: back to the default, nothing to check.
    await expect(enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { vmstatestorage: '' } })).resolves.not.toBeNull()
  })

  it('provider: vmstatestorage is not checked', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    await expect(enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { vmstatestorage: 'any' } })).resolves.toBeNull()
  })

  it('iaas: non-disk keys (net0, cores) are ignored', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    const body = { net0: 'virtio,bridge=vmbr0', cores: '4' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0, importRefs: [] })
    expect(body.net0).toBe('virtio,bridge=vmbr0')
    expect(body.cores).toBe('4')
  })

  it('iaas: a spoofed cdrom on a data disk key is still stamped with the storage QoS caps', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const body = { scsi0: 'ceph-nvme:vm-100-disk-0,media=cdrom,iops_rd=99999' }
    await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(body.scsi0).toBe('ceph-nvme:vm-100-disk-0,media=cdrom,iops_rd=5000,iops_wr=4000,mbps_rd=500')
  })

  it('iaas: a lxc unusedN key is validated against scope (the config route forwards it, so it must be too)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    const body = { unused0: 'local-lvm:vm-100-disk-3' }
    await expect(
      enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'lxc', body }),
    ).rejects.toThrow(/local-lvm/)
  })

  it('iaas: a null vdcScope (should not happen post-contract-fix) throws rather than fail-open', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: null })
    const body = { scsi0: 'ceph-nvme:32' }
    await expect(
      enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body }),
    ).rejects.toThrow(DriveScopeError)
  })

  it('iaas: two disks on the same policied storage accumulate their metering', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const body = { scsi0: 'ceph-nvme:10', scsi1: 'ceph-nvme:20' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toEqual({ addStorageMbByStorage: { 'ceph-nvme': 30720 }, totalAddMb: 30720, importRefs: [] })
  })

  it('iaas: a connectionId absent from storagesByConnection denies every storage-bearing key (empty set)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    const body = { scsi0: 'ceph-nvme:32' }
    await expect(
      enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-OTHER', conn, node: 'pve1', type: 'qemu', body }),
    ).rejects.toThrow(DriveScopeError)
  })

  it('iaas: import-from with a ZERO declared allocation is captured as an importRef, not metered directly (Finding I2)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:0,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toEqual({
      addStorageMbByStorage: {},
      totalAddMb: 0,
      importRefs: [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 0 }],
    })
  })

  it('iaas: import-from with NO declared allocation (bare volid head) is also captured as an importRef', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:vm-100-disk-1,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result?.importRefs).toEqual([
      { key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 0 },
    ])
  })

  it('iaas: import-from WITH an explicit non-zero size is metered for the declared part AND still captured as an importRef (residual fix)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:16,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toEqual({
      addStorageMbByStorage: { gold: 16384 },
      totalAddMb: 16384,
      importRefs: [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 16384 }],
    })
  })

  it.each(['0', '0.0', '00'])('iaas lxc: a volume of size %s, which Proxmox creates without a limit, is refused', async (size) => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const args = { tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'lxc' as const }
    await expect(enforceTenantDrives({ ...args, body: { rootfs: `gold:${size}` } })).rejects.toMatchObject({ status: 400 })
    await expect(enforceTenantDrives({ ...args, body: { mp0: `gold:${size},mp=/data` } })).rejects.toMatchObject({ status: 400 })
  })

  describe('the size= of a line', () => {
    const G = 1024 ** 3
    const write = async (body: Record<string, any>, over: Record<string, unknown> = {}): Promise<Record<string, any>> => {
      getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
      const result = await enforceTenantDrives({
        tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body,
        currentConfig: { scsi1: 'gold:vm-100-disk-1,size=20G' }, ...over,
      })
      return { ...body, bindDigest: result?.bindDigest }
    }

    it.each([
      ['a smaller one', 'gold:vm-100-disk-1,size=1M'],
      ['none', 'gold:vm-100-disk-1'],
      ['one PVE reads as nothing', 'gold:vm-100-disk-1,size=0'],
    ])('is the one its storage reports, when the tenant sends %s', async (_what, line) => {
      pveFetchMock.mockResolvedValue({ size: 20 * G })
      const body = await write({ scsi1: line })
      expect(body.scsi1).toBe('gold:vm-100-disk-1,size=20G')
      // A size read now is only right for the config read now.
      expect(body.bindDigest).toBe(true)
      expect(pveFetchMock).toHaveBeenCalledWith({ id: 'conn-1' }, '/nodes/pve1/storage/gold/content/gold%3Avm-100-disk-1')
    })

    it('corrects a false size the guest already carries', async () => {
      pveFetchMock.mockResolvedValue({ size: 20 * G })
      const body = await write({ scsi1: 'gold:vm-100-disk-1,size=1M' }, { currentConfig: { scsi1: 'gold:vm-100-disk-1,size=1M' } })
      expect(body.scsi1).toBe('gold:vm-100-disk-1,size=20G')
    })

    it.each(['gold:vm-100-disk-1,size=20G', 'gold:vm-100-disk-1,size=20480M,cache=writeback,iothread=1'])('leaves a line with the right size as it is: %s', async (line) => {
      pveFetchMock.mockResolvedValue({ size: 20 * G })
      expect((await write({ scsi1: line })).scsi1).toBe(line)
    })

    it('keeps the other options, and the size PVE would write', async () => {
      pveFetchMock.mockResolvedValue({ size: 528 * 1024 })
      expect((await write({ scsi1: 'gold:vm-100-disk-1,size=1M,cache=writeback,iothread=1' })).scsi1)
        .toBe('gold:vm-100-disk-1,cache=writeback,iothread=1,size=528K')
    })

    it('is the one of the configuration when the storage does not answer, never the one sent', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      pveFetchMock.mockRejectedValue(new Error('HTTP 595'))
      expect((await write({ scsi1: 'gold:vm-100-disk-1,size=1M' })).scsi1).toBe('gold:vm-100-disk-1,size=20G')
      expect((await write({ scsi1: 'gold:vm-100-disk-1,size=1M' }, { currentConfig: {}, runningConfig: { scsi1: 'gold:vm-100-disk-1,size=9G' } })).scsi1)
        .toBe('gold:vm-100-disk-1,size=9G')
      // Unknown everywhere: PVE measures a volume it did not have on that key.
      expect((await write({ scsi2: 'gold:vm-100-disk-7,size=1M,ssd=1' })).scsi2).toBe('gold:vm-100-disk-7,ssd=1')
      warn.mockRestore()
    })

    it('is left to PVE for a new volume and a detached one, which are not measured', async () => {
      const body = await write({ scsi2: 'gold:8,size=1M', scsi3: 'gold:0,import-from=gold:vm-100-disk-1,size=1M', ide2: 'gold:cloudinit,media=cdrom', unused0: 'gold:vm-100-disk-9,size=1M' })
      expect(body).toMatchObject({ scsi2: 'gold:8', scsi3: 'gold:0,import-from=gold:vm-100-disk-1', ide2: 'gold:cloudinit,media=cdrom', unused0: 'gold:vm-100-disk-9' })
      expect(body.bindDigest).toBeFalsy()
      expect(pveFetchMock).not.toHaveBeenCalled()
      const ct = { rootfs: 'gold:8,size=1M', mp0: 'gold:4,mp=/data,size=1M' }
      await write(ct, { type: 'lxc', currentConfig: null, create: true })
      expect(ct).toMatchObject({ rootfs: 'gold:8', mp0: 'gold:4,mp=/data' })
    })

    it('of an ISO is left alone', async () => {
      expect((await write({ ide2: 'gold:iso/debian.iso,media=cdrom,size=630M' })).ide2).toBe('gold:iso/debian.iso,media=cdrom,size=630M')
      expect(pveFetchMock).not.toHaveBeenCalled()
    })

    it.each(['provider', 'msp'])('is what a %s caller sends', async (kind) => {
      getTenantInfrastructureScopeMock.mockResolvedValue({ kind })
      const body = { scsi1: 'gold:vm-100-disk-1,size=1M' }
      await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
      expect(body.scsi1).toBe('gold:vm-100-disk-1,size=1M')
      expect(pveFetchMock).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['qemu', { scsi1: 'gold:1,volume=gold:200' }],
    ['qemu', { scsi1: 'gold:1,volume=other:1' }],
    ['qemu', { ide2: 'none,media=cdrom,volume=gold:iso/custom-globex-x.iso' }],
    ['qemu', { scsi1: 'gold:1,file=gold:200' }],
    ['lxc', { mp0: 'gold:1,mp=/data,volume=gold:200' }],
  ] as const)('iaas %s: a line naming its volume a second time is refused: %j', async (type, body) => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    await expect(enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type, body: { ...body } }))
      .rejects.toMatchObject({ status: 400 })
  })

  it('iaas: a plain zero-size volid without import-from produces no importRef', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0, importRefs: [] })
  })

  describe('read-only ISO libraries (#894)', () => {
    // Visible = ceph + isolib, writable = ceph only, isolib granted as a library.
    const libScope = () => ({
      kind: 'iaas',
      vdcScope: {
        storagesByConnection: new Map([['conn-1', new Set(['ceph', 'isolib'])]]),
        writableStoragesByConnection: new Map([['conn-1', new Set(['ceph'])]]),
        isoLibrariesByConnection: new Map([['conn-1', new Set(['isolib'])]]),
        storagePoliciesByConnection: new Map([['conn-1', new Map()]]),
      },
    })

    it('a CD/DVD drive on the library passes, unstamped and unmetered', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      const body = { ide2: 'isolib:iso/x.iso,media=cdrom' }
      const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
      expect(body.ide2).toBe('isolib:iso/x.iso,media=cdrom')
      expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0, importRefs: [] })
    })

    it("a CD/DVD drive mounting another tenant's upload on the library is refused", async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      await expect(
        enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { ide2: 'isolib:iso/custom-other-secret.iso,media=cdrom' } }),
      ).rejects.toThrow(/custom-other-secret\.iso" is not yours to mount/)
      // A custom- file matching no tenant is nobody's either.
      await expect(
        enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { ide2: 'isolib:iso/custom-nobody-x.iso,media=cdrom' } }),
      ).rejects.toThrow(DriveScopeError)
    })

    it("a CD/DVD drive mounting the tenant's own upload or a provider ISO on the library passes", async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      const body = { ide2: 'isolib:iso/custom-acme-rescue.iso,media=cdrom', ide3: 'isolib:iso/debian.iso,media=cdrom' }
      const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
      expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0, importRefs: [] })
    })

    it('ownership resolves on the LONGEST slug: acme may not mount custom-acme-prod-x.iso', async () => {
      tenantFindManyMock.mockResolvedValue([{ id: 't1', slug: 'acme' }, { id: 't3', slug: 'acme-prod' }])
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      await expect(
        enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { ide2: 'isolib:iso/custom-acme-prod-x.iso,media=cdrom' } }),
      ).rejects.toThrow(/not yours to mount/)
    })

    it("a storage the tenant writes to: another tenant's named file is refused, any other name is its own", async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      const mount = (iso: string) => enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { ide2: `ceph:iso/${iso},media=cdrom` } })
      await expect(mount('custom-other-x.iso')).rejects.toThrow(/not yours to mount/)
      await expect(mount('custom-nobody-x.iso')).resolves.toBeTruthy()
      await expect(mount('debian.iso')).resolves.toBeTruthy()
    })

    it('an import source is judged as a mounted file is, and never comes from a library', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      const from = (source: string) => enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { scsi0: `ceph:0,import-from=${source}` } })
      await expect(from('ceph:import/custom-other-x.qcow2')).rejects.toThrow(DriveScopeError)
      await expect(from('isolib:import/golden.qcow2')).rejects.toThrow(DriveScopeError)
      await expect(from('ceph:backup/vzdump-qemu-200.vma.zst')).rejects.toThrow(DriveScopeError)
      await expect(from('ceph:import/custom-other-x.ova/disk.vmdk')).rejects.toThrow(/not yours to mount/)
      await expect(from('ceph:import/custom-acme-x.ova/disk.vmdk')).resolves.toBeTruthy()
      await expect(from('ceph:import/custom-acme-x.qcow2')).resolves.toBeTruthy()
      await expect(from('ceph:import/mine.qcow2')).resolves.toBeTruthy()
    })

    it('a data disk on the library throws DriveScopeError naming the read-only library', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      await expect(
        enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { scsi1: 'isolib:8' } }),
      ).rejects.toThrow(DriveScopeError)
      await expect(
        enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body: { scsi1: 'isolib:8' } }),
      ).rejects.toThrow(/read-only ISO library/)
    })

    it('a data disk on the writable storage next to a library still passes', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(libScope())
      const body = { scsi1: 'ceph:8' }
      const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
      expect(result).toEqual({ addStorageMbByStorage: { ceph: 8192 }, totalAddMb: 8192, importRefs: [] })
    })

    it('a fixture WITHOUT the two new maps keeps the pre-#894 behaviour: every visible storage is writable', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph', 'isolib']))
      const body = { scsi1: 'isolib:8' }
      const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
      expect(result).toEqual({ addStorageMbByStorage: { isolib: 8192 }, totalAddMb: 8192, importRefs: [] })
    })
  })
})

describe('enforceTenantDrives: files and storages next to the disks', () => {
  const guard = (type: 'qemu' | 'lxc', body: Record<string, any>, extra: Record<string, unknown> = {}) =>
    enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type, body, ...extra } as any)

  beforeEach(() => {
    getTenantInfrastructureScopeMock.mockResolvedValue({
      kind: 'iaas',
      vdcScope: {
        storagesByConnection: new Map([['conn-1', new Set(['ceph', 'isolib'])]]),
        writableStoragesByConnection: new Map([['conn-1', new Set(['ceph'])]]),
        isoLibrariesByConnection: new Map([['conn-1', new Set(['isolib'])]]),
        storagePoliciesByConnection: new Map([['conn-1', new Map()]]),
      },
    })
  })

  it('cicustom names files of the tenant only', async () => {
    await expect(guard('qemu', { cicustom: 'user=ceph:snippets/web-1-user-data.yaml' })).rejects.toThrow(/cicustom/)
    await expect(guard('qemu', { cicustom: 'user=ceph:snippets/custom-other-a.yaml' })).rejects.toThrow(DriveScopeError)
    await expect(guard('qemu', { cicustom: 'user=ceph:snippets/custom-acme-a.yaml,vendor=ceph:snippets/base.yaml' })).rejects.toThrow(DriveScopeError)
    await expect(guard('qemu', { cicustom: 'user=ceph:snippets/custom-acme-a.yaml' })).resolves.toBeTruthy()
    await expect(guard('qemu', { cicustom: '' })).resolves.toBeTruthy()
  })

  it('cicustom keeps a file the guest already carries, whoever placed it', async () => {
    const currentConfig = { cicustom: 'vendor=snip:snippets/base.yaml' }
    await expect(guard('qemu', { cicustom: 'vendor=snip:snippets/base.yaml' }, { currentConfig })).resolves.toBeTruthy()
    await expect(guard('qemu', { cicustom: 'vendor=snip:snippets/other.yaml' }, { currentConfig })).rejects.toThrow(DriveScopeError)
  })

  it('a container without a root disk gets the default one on the storage it names, counted', async () => {
    const body: Record<string, any> = { vmid: 100, storage: 'ceph' }
    expect(await guard('lxc', body, { create: true })).toMatchObject({ totalAddMb: 4096, addStorageMbByStorage: { ceph: 4096 } })
    expect(body.rootfs).toBe('ceph:4')
    await expect(guard('lxc', { vmid: 100 }, { create: true })).rejects.toThrow(/rootfs/)
    await expect(guard('lxc', { vmid: 100, storage: 'other' }, { create: true })).rejects.toThrow(DriveScopeError)
    await expect(guard('lxc', { vmid: 100, storage: 'isolib', rootfs: 'ceph:4' }, { create: true })).rejects.toThrow(DriveScopeError)
    await expect(guard('lxc', { vmid: 100, storage: ['other'], rootfs: 'ceph:4' }, { create: true })).rejects.toThrow(DriveScopeError)
  })

  it('a container template comes from a storage of the vDC', async () => {
    const create = (ostemplate: string) => guard('lxc', { vmid: 100, rootfs: 'ceph:4', ostemplate }, { create: true })
    await expect(create('ceph:vztmpl/debian.tar.zst')).resolves.toBeTruthy()
    await expect(create('other:vztmpl/debian.tar.zst')).rejects.toThrow(/ostemplate/)
    await expect(create('ceph:vztmpl/custom-other-app.tar.zst')).rejects.toThrow(DriveScopeError)
  })

  it('an option outside the ones a tenant may set is refused on creation', async () => {
    await expect(guard('qemu', { vmid: 100, hookscript: 'ceph:snippets/a.pl' }, { create: true })).rejects.toThrow(/hookscript/)
  })
})

describe('enforceTenantDrives + meterImportRefs combined (Finding I2 residual: declared-size shortcut)', () => {
  const gold32g = [{ volid: 'gold:vm-100-disk-0', size: 32 * 1024 * 1024 * 1024, content: 'images' }]

  it('gold:1,import-from=<32G volid> meters 32768 total for the tier (declared + delta, not double-counted)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:1,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result?.addStorageMbByStorage).toEqual({ gold: 1024 })

    pveFetchMock.mockResolvedValue(gold32g)
    const imported = await meterImportRefs({ id: 'conn-1' }, 'pve1', result!.importRefs)
    expect(imported).toEqual({ addStorageMbByStorage: { gold: 31744 }, totalAddMb: 31744 })

    const combined = result!.addStorageMbByStorage.gold + imported.addStorageMbByStorage.gold
    expect(combined).toBe(32768)
  })

  it('declared 0 keeps metering the full 32768 (non-regression)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:0,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result?.addStorageMbByStorage).toEqual({})

    pveFetchMock.mockResolvedValue(gold32g)
    const imported = await meterImportRefs({ id: 'conn-1' }, 'pve1', result!.importRefs)
    expect(imported.addStorageMbByStorage).toEqual({ gold: 32768 })

    const combined = (result!.addStorageMbByStorage.gold ?? 0) + imported.addStorageMbByStorage.gold
    expect(combined).toBe(32768)
  })

  it('a source resolution failure keeps the declared metering (1024) and allows (fail-open unchanged)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['gold']))
    const body = { scsi0: 'gold:1,import-from=gold:vm-100-disk-0' }
    const result = await enforceTenantDrives({ tenantId: 't1', targetVmid: '100', connectionId: 'conn-1', conn, node: 'pve1', type: 'qemu', body })
    expect(result?.addStorageMbByStorage).toEqual({ gold: 1024 })

    pveFetchMock.mockRejectedValue(new Error('storage unreachable'))
    const imported = await meterImportRefs({ id: 'conn-1' }, 'pve1', result!.importRefs)
    expect(imported).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0 })

    const combined = result!.addStorageMbByStorage.gold + (imported.addStorageMbByStorage.gold ?? 0)
    expect(combined).toBe(1024)
  })
})

describe('meterImportRefs (Finding I2)', () => {
  const refs = [
    { key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 0 },
  ]

  it('resolves the source volid size (bytes -> MB) against the target storage', async () => {
    pveFetchMock.mockResolvedValue([
      { volid: 'gold:vm-100-disk-0', size: 32 * 1024 * 1024 * 1024, content: 'images' },
    ])
    const result = await meterImportRefs({ id: 'conn-1' }, 'pve1', refs)
    expect(result).toEqual({ addStorageMbByStorage: { gold: 32768 }, totalAddMb: 32768 })
  })

  it('fetches each DISTINCT source storage only once, even with multiple refs on it', async () => {
    pveFetchMock.mockResolvedValue([
      { volid: 'gold:vm-100-disk-0', size: 8 * 1024 * 1024 * 1024, content: 'images' },
      { volid: 'gold:vm-100-disk-2', size: 4 * 1024 * 1024 * 1024, content: 'images' },
    ])
    const twoRefs = [
      { key: 'scsi0', targetStorage: 'silver', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 0 },
      { key: 'scsi1', targetStorage: 'silver', sourceVolid: 'gold:vm-100-disk-2', declaredMb: 0 },
    ]
    const result = await meterImportRefs({ id: 'conn-1' }, 'pve1', twoRefs)
    expect(result).toEqual({ addStorageMbByStorage: { silver: 12288 }, totalAddMb: 12288 })
    const contentCalls = pveFetchMock.mock.calls.filter((c) => String(c[1]).includes('/storage/gold/content'))
    expect(contentCalls.length).toBe(1)
  })

  it('meters only the delta above declaredMb, never the full source size again', async () => {
    pveFetchMock.mockResolvedValue([
      { volid: 'gold:vm-100-disk-0', size: 8 * 1024 * 1024 * 1024, content: 'images' },
    ])
    const declaredRef = [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 8192 }]
    const result = await meterImportRefs({ id: 'conn-1' }, 'pve1', declaredRef)
    expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0 })
  })

  it('a declaredMb larger than the source (should not happen, defensive) never goes negative', async () => {
    pveFetchMock.mockResolvedValue([
      { volid: 'gold:vm-100-disk-0', size: 4 * 1024 * 1024 * 1024, content: 'images' },
    ])
    const overDeclaredRef = [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'gold:vm-100-disk-0', declaredMb: 999999 }]
    const result = await meterImportRefs({ id: 'conn-1' }, 'pve1', overDeclaredRef)
    expect(result).toEqual({ addStorageMbByStorage: {}, totalAddMb: 0 })
  })

  it('meters a file of an import directory at the size of the disk it holds, not at the size of the file', async () => {
    const importRef = [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'nfs:import/small.qcow2', declaredMb: 1024 }]
    pveFetchMock.mockImplementation(async (_conn: any, path: string) => path.endsWith('/content')
      ? [{ volid: 'nfs:import/small.qcow2', size: 200 * 1024, content: 'import' }]
      : { size: 5 * 1024 ** 3 })
    expect(await meterImportRefs({ id: 'conn-1' }, 'pve1', importRef)).toEqual({ addStorageMbByStorage: { gold: 4096 }, totalAddMb: 4096 })
    expect(pveFetchMock.mock.calls.at(-1)![1]).toBe('/nodes/pve1/storage/nfs/content/nfs%3Aimport%2Fsmall.qcow2')
  })

  it('fail-open: an import file that cannot be measured counts at the size of the file', async () => {
    const importRef = [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'nfs:import/a.raw', declaredMb: 0 }]
    pveFetchMock.mockImplementation(async (_conn: any, path: string) => {
      if (path.endsWith('/content')) return [{ volid: 'nfs:import/a.raw', size: 2 * 1024 ** 3, content: 'import' }]
      throw new Error('HTTP 500')
    })
    expect((await meterImportRefs({ id: 'conn-1' }, 'pve1', importRef)).totalAddMb).toBe(2048)
  })

  it('fail-open: a listing failure is skipped, not thrown', async () => {
    pveFetchMock.mockRejectedValue(new Error('storage unreachable'))
    await expect(meterImportRefs({ id: 'conn-1' }, 'pve1', refs)).resolves.toEqual({
      addStorageMbByStorage: {},
      totalAddMb: 0,
    })
  })

  it('refuses a source that is not on its storage, which nothing measures', async () => {
    pveFetchMock.mockResolvedValue([{ volid: 'gold:some-other-disk', size: 1024, content: 'images' }])
    await expect(meterImportRefs({ id: 'conn-1' }, 'pve1', refs)).rejects.toThrow(DriveScopeError)
    await expect(meterImportRefs({ id: 'conn-1' }, 'pve1', refs)).rejects.toThrow(/scsi0: .*gold:vm-100-disk-0/)
  })

  // The listing has the archive, not the disks it holds.
  it('measures a disk of an archive on its own, or refuses it', async () => {
    const ova = [{ key: 'scsi0', targetStorage: 'gold', sourceVolid: 'nfs:import/x.ova/disk.vmdk', declaredMb: 0 }]
    let size: () => unknown = () => ({ size: 5 * 1024 ** 3 })
    pveFetchMock.mockImplementation(async (_conn: any, path: string) => path.endsWith('/content') ? [{ volid: 'nfs:import/x.ova', size: 1024 ** 3, content: 'import' }] : size())
    expect((await meterImportRefs({ id: 'conn-1' }, 'pve1', ova)).totalAddMb).toBe(5120)
    size = () => { throw new Error('HTTP 500') }
    await expect(meterImportRefs({ id: 'conn-1' }, 'pve1', ova)).rejects.toThrow(DriveScopeError)
  })

  it('fail-open: a non-array listing payload is skipped, not thrown (defect 2)', async () => {
    pveFetchMock.mockResolvedValue({ error: 'not an array' } as any)
    await expect(meterImportRefs({ id: 'conn-1' }, 'pve1', refs)).resolves.toEqual({
      addStorageMbByStorage: {},
      totalAddMb: 0,
    })
  })
})

describe('restampGuestDrives (Finding I1)', () => {
  const gold = { policyId: 'p-gold', name: 'Gold', iopsRd: 5000, iopsWr: 4000, mbpsRd: 500, mbpsWr: null }

  it('builds a PUT patch only for DATA disks whose storage carries a policy, and returns the stamped keys', async () => {
    pveFetchMock.mockImplementation(async (_conn: any, _path: string, opts?: any) => {
      if (opts?.method === 'PUT') return null
      return {
        scsi0: 'ceph-nvme:vm-101-disk-0,iops_rd=1',
        scsi1: 'ceph-hdd:vm-101-disk-1,iops_rd=1',
      }
    })
    const policies = new Map([['ceph-nvme', gold]])
    const result = await restampGuestDrives({
      conn: { id: 'conn-1' }, configPath: '/nodes/pve1/qemu/101/config', policies, logTag: '[test-restamp]',
    })

    const putCall = pveFetchMock.mock.calls.find((c) => c[2]?.method === 'PUT')
    expect(putCall).toBeTruthy()
    const patch = new URLSearchParams(String(putCall?.[2]?.body))
    expect(patch.get('scsi0')).toBe('ceph-nvme:vm-101-disk-0,iops_rd=5000,iops_wr=4000,mbps_rd=500')
    expect(patch.has('scsi1')).toBe(false)
    expect(result).toEqual({ stamped: ['scsi0'] })
  })

  it('skips the PUT entirely when nothing would change, and returns an empty stamped array', async () => {
    pveFetchMock.mockImplementation(async (_conn: any, _path: string, opts?: any) => {
      if (opts?.method === 'PUT') return null
      return { scsi0: 'ceph-hdd:vm-101-disk-0' }
    })
    const policies = new Map([['ceph-nvme', gold]])
    const result = await restampGuestDrives({
      conn: { id: 'conn-1' }, configPath: '/nodes/pve1/qemu/101/config', policies, logTag: '[test-restamp]',
    })
    expect(pveFetchMock.mock.calls.some((c) => c[2]?.method === 'PUT')).toBe(false)
    expect(result).toEqual({ stamped: [] })
  })

  it('swallows a GET/PUT failure, never throws, and returns an empty stamped array', async () => {
    pveFetchMock.mockRejectedValue(new Error('PVE unreachable'))
    const policies = new Map([['ceph-nvme', gold]])
    await expect(restampGuestDrives({
      conn: { id: 'conn-1' }, configPath: '/nodes/pve1/qemu/101/config', policies, logTag: '[test-restamp]',
    })).resolves.toEqual({ stamped: [] })
  })
})
