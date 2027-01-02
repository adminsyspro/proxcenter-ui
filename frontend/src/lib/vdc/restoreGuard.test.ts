import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  pveFetch: vi.fn(), range: vi.fn(), networks: vi.fn(), bound: vi.fn(), reserve: vi.fn(), release: vi.fn(), gpu: vi.fn(),
}))

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: h.pveFetch }))
vi.mock('@/lib/tenant/vmidRange', () => ({ checkVmidAgainstTenantRange: h.range }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdcPbsPveStorage: { findFirst: h.bound } } }))
vi.mock('@/lib/gpu/vdcGuard', async io => ({ ...(await io<typeof import('@/lib/gpu/vdcGuard')>()), tenantAddsGpu: h.gpu }))
vi.mock('./quota', () => ({ checkAndReserveVdcQuota: h.reserve }))
vi.mock('./vnets', async io => ({ ...(await io<typeof import('./vnets')>()), getAllowedNetworksForTenant: h.networks }))

import { backupGuest, guardTenantRestore, sameGuest, type TenantRestore } from './restoreGuard'

const VZDUMP = 'nfs:backup/vzdump-qemu-111-2026_08_11-15_51_33.vma.zst'
const PBS = 'pbs-acme:backup/vm/999/2026-08-11T15:51:33Z'
const META = 'meta: creation-qemu=9.0.2,ctime=1700000000'
const ARCHIVE = `cores: 4\nmemory: 8192\n${META}\nnet0: virtio=BC:24:11:00:00:01,bridge=vnet1\nscsi0: gold:vm-111-disk-0,size=32G\n[snap]\nscsi1: gold:vm-111-disk-1,size=900G\n`

/** What the cluster answers: guests, the config inside the backup, the live configs. */
const pve = {
  resources: [] as any[],
  archive: ARCHIVE as unknown,
  configs: {} as Record<string, Record<string, unknown>>,
}

function restore(over: Partial<TenantRestore> = {}) {
  return guardTenantRestore({
    tenantId: 't1', connectionId: 'c1', conn: {} as any,
    infra: {
      kind: 'iaas',
      vdcScope: {
        connectionIds: new Set(['c1']),
        nodesByConnection: new Map([['c1', new Set(['n1'])]]),
        poolsByConnection: new Map([['c1', new Set(['pool-1'])]]),
        storagesByConnection: new Map([['c1', new Set(['gold', 'nfs'])]]),
        writableStoragesByConnection: new Map([['c1', new Set(['gold', 'nfs'])]]),
      } as any,
    },
    vdc: { vdcId: 'v1', poolName: 'pool-1', quota: { maxVcpus: 8 }, storagePolicies: [] } as any,
    node: 'n1', type: 'qemu', vmid: '222', archive: VZDUMP, sourceVerified: false, overwritten: null, overrides: {},
    ...over,
  })
}

/** The status of a refusal, or 'ok'. */
const outcome = async (over?: Partial<TenantRestore>) => {
  const verdict = await restore(over)
  return 'denied' in verdict ? verdict.denied.status : 'ok'
}
const reserved = () => h.reserve.mock.calls[0]?.[3]

beforeEach(() => {
  pve.resources = [
    { type: 'qemu', vmid: 111, node: 'n1', pool: 'pool-1' },
    { type: 'qemu', vmid: 500, node: 'n1', pool: 'other' },
  ]
  pve.archive = ARCHIVE
  pve.configs = { '/nodes/n1/qemu/111/config': { cores: 2, memory: '4096', meta: 'creation-qemu=9.0.2,ctime=1700000000', scsi0: 'gold:vm-111-disk-0,size=20G' } }
  h.pveFetch.mockReset().mockImplementation(async (_c: unknown, path: string) => {
    if (path.startsWith('/cluster/resources')) return pve.resources
    if (path.includes('/vzdump/extractconfig')) {
      if (pve.archive instanceof Error) throw pve.archive
      return pve.archive
    }
    const config = pve.configs[path]
    if (!config) throw new Error(`unexpected ${path}`)
    return config
  })
  h.range.mockReset().mockResolvedValue({ ok: true })
  h.networks.mockReset().mockResolvedValue(new Map([['vnet1', { kind: 'vnet', vlanRanges: [] }]]))
  h.bound.mockReset().mockResolvedValue(null)
  h.release.mockReset()
  h.gpu.mockReset().mockResolvedValue('none')
  h.reserve.mockReset().mockResolvedValue({ allowed: true, violations: [], release: h.release })
})

describe('the backup is the tenant\'s', () => {
  it('a vzdump archive of a guest it holds', async () => {
    expect(await outcome()).toBe('ok')
  })

  it('refused when the guest is another one\'s, unknown, or the volume names none', async () => {
    expect(await outcome({ archive: VZDUMP.replace('111', '500') })).toBe(403)
    expect(await outcome({ archive: VZDUMP.replace('111', '777') })).toBe(403)
    expect(await outcome({ archive: 'nfs:backup/export.vma.zst' })).toBe(403)
    expect(await outcome({ archive: 'nfs:vztmpl/debian.tar.zst' })).toBe(403)
    expect(await outcome({ archive: VZDUMP, type: 'lxc' })).toBe(403)
    expect(h.reserve).not.toHaveBeenCalled()
  })

  it('refused when the VMID now belongs to another guest than the one backed up', async () => {
    pve.configs['/nodes/n1/qemu/111/config'].meta = 'creation-qemu=9.0.2,ctime=1800000000'
    expect(await outcome()).toBe(403)
  })

  it('any snapshot of a PBS namespace of its vDC, whatever the guest', async () => {
    expect(await outcome({ archive: PBS })).toBe(403)
    h.bound.mockResolvedValue({ id: 'b1' })
    expect(await outcome({ archive: PBS })).toBe('ok')
    h.bound.mockResolvedValue(null)
    expect(await outcome({ archive: PBS, sourceVerified: true })).toBe('ok')
    expect(await outcome({ archive: 'pbs-acme:../x', sourceVerified: true })).toBe(403)
  })

  it('503 when the guests or the backed-up config cannot be read', async () => {
    pve.archive = new Error('timeout')
    expect(await outcome()).toBe(503)
    pve.archive = ARCHIVE
    pve.resources = null as any
    expect(await outcome()).toBe(503)
  })
})

describe('where the restored guest lands', () => {
  it('a new guest takes a VMID of the tenant range, a replaced one keeps its own', async () => {
    h.range.mockResolvedValue({ ok: false, status: 400, error: 'range' })
    expect(await outcome()).toBe(400)
    expect(h.range).toHaveBeenCalledWith('t1', 222)
    expect(await outcome({ vmid: '111', overwritten: { node: 'n1', type: 'qemu' } })).toBe('ok')
  })

  it('without a target, each disk must return to a storage of the vDC', async () => {
    pve.archive = ARCHIVE.replace('scsi0: gold:', 'scsi0: provider-ssd:')
    expect(await outcome()).toBe(403)
    expect(await outcome({ targetStorage: 'gold' })).toBe('ok')
  })

  it('a network card must be on a network of the vDC, unless the replaced guest carries it already', async () => {
    pve.archive = ARCHIVE.replace('bridge=vnet1', 'bridge=vmbr0')
    expect(await outcome()).toBe(403)
    pve.configs['/nodes/n1/qemu/111/config'].net0 = 'virtio=BC:24:11:00:00:01,bridge=vmbr0'
    expect(await outcome({ vmid: '111', overwritten: { node: 'n1', type: 'qemu' } })).toBe('ok')
  })
})

describe('the devices of the host a backup names', () => {
  const over = { vmid: '111', overwritten: { node: 'n1', type: 'qemu' } }

  it.each(['usb0: mapping=dongle', 'usb1: host=1234:5678', 'hostpci0: mapping=nic', 'serial0: /dev/ttyS0', 'args: -device x'])('refuses %s, on a new guest or over one without it', async (line) => {
    pve.archive = `${line}\n${ARCHIVE}`
    expect(await outcome()).toBe(403)
    expect(await outcome(over)).toBe(403)
    expect(h.reserve).not.toHaveBeenCalled()
  })

  it('lets the replaced guest keep the one it carries', async () => {
    pve.archive = `usb0: mapping=dongle\n${ARCHIVE}`
    pve.configs['/nodes/n1/qemu/111/config'].usb0 = 'mapping=dongle'
    expect(await outcome(over)).toBe('ok')
    pve.configs['/nodes/n1/qemu/111/config'].usb0 = 'mapping=other'
    expect(await outcome(over)).toBe(403)
  })

  it('leaves a GPU to the contingent of the vDC, and what is no device alone', async () => {
    pve.archive = `hostpci0: mapping=gpu\nusb0: spice\nserial0: socket\n${ARCHIVE}`
    for (const verdict of ['adds', 'unknown']) {
      h.gpu.mockResolvedValue(verdict)
      expect(await outcome()).toBe('ok')
    }
  })
})

describe('quota', () => {
  it('counts the backed-up guest as a creation, its snapshots apart', async () => {
    const verdict = await restore()
    expect(reserved()).toEqual({ type: 'create', target: { vcpus: 4, ramMb: 8192 }, addStorageMb: 32768, addStorageMbByStorage: { gold: 32768 }, addVms: 1 })
    expect(verdict).toEqual({ release: h.release })
  })

  it('counts the settings sent over the backed-up ones', async () => {
    await restore({ overrides: { memory: 'current=65536', cores: 8, sockets: 2 } })
    expect(reserved()).toMatchObject({ target: { vcpus: 16, ramMb: 65536 } })
    expect(await outcome({ overrides: { memory: 'lots' } })).toBe(400)
  })

  it('over an existing guest, counts what the restore adds to it', async () => {
    await restore({ vmid: '111', overwritten: { node: 'n1', type: 'qemu' } })
    expect(reserved()).toEqual({ type: 'config', target: { vcpus: 4, ramMb: 8192 }, addStorageMb: 12288, addStorageMbByStorage: { gold: 12288 }, addVms: 0 })
  })

  it('409 past the quota', async () => {
    h.reserve.mockResolvedValue({ allowed: false, violations: ['RAM'], release: () => {} })
    expect(await outcome()).toBe(409)
  })

  it('a container without a CPU count needs one where the vCPUs are limited', async () => {
    pve.resources = [{ type: 'lxc', vmid: 111, node: 'n1', pool: 'pool-1' }]
    pve.archive = 'memory: 512\nnet0: name=eth0,bridge=vnet1,hwaddr=BC:24:11:00:00:02\nrootfs: gold:vm-111-disk-0,size=8G\n'
    pve.configs = { '/nodes/n1/lxc/111/config': { net0: 'name=eth0,bridge=vnet1,hwaddr=bc:24:11:00:00:02' } }
    const ct = { type: 'lxc' as const, archive: 'nfs:backup/vzdump-lxc-111-2026_08_11-15_51_33.tar.zst' }
    expect(await outcome(ct)).toBe(400)
    expect(await outcome({ ...ct, overrides: { cores: 2 } })).toBe('ok')
  })
})

describe('helpers', () => {
  it('backupGuest reads the names Proxmox gives', () => {
    expect(backupGuest(VZDUMP)).toEqual({ type: 'qemu', vmid: '111', pbs: false })
    expect(backupGuest(PBS)).toEqual({ type: 'qemu', vmid: '999', pbs: true })
    expect(backupGuest('nfs:backup/x/vzdump-qemu-111-2026_08_11-15_51_33.vma')).toBeNull()
  })

  it('sameGuest needs a mark in common: identity, creation time, then a network card', () => {
    expect(sameGuest({ meta: 'uid=a,ctime=1' }, { meta: 'uid=b,ctime=1' })).toBe(false)
    expect(sameGuest({ meta: 'ctime=1' }, { meta: 'uid=b,ctime=1' })).toBe(true)
    expect(sameGuest({ net0: 'virtio=BC:24:11:00:00:01' }, { net3: 'e1000=bc:24:11:00:00:01' })).toBe(true)
    expect(sameGuest({}, {})).toBe(false)
  })
})

describe('the CPU settings the vDC locks', () => {
  const computePolicy = { cpuModelMode: 'unrestricted', cpuAllowedModels: [], cpuDefaultModel: null, cpuAdvancedSettings: false }
  const vdc = { vdcId: 'v1', poolName: 'pool-1', quota: null, storagePolicies: [], computePolicy } as any
  const kept = async (over: Partial<TenantRestore> = {}) => {
    const verdict = await restore({ vdc, ...over })
    return 'denied' in verdict ? verdict.denied.status : verdict.cpu
  }
  beforeEach(() => { pve.configs['/nodes/n1/qemu/111/config'].cpulimit = '1' })

  it('are the ones of the guest the restore replaces', async () => {
    expect(await kept({ vmid: '111', overwritten: { node: 'n1', type: 'qemu' } })).toEqual({ cpulimit: '1' })
  })

  it('follow the guest of the backup over another guest, whose own are not copied', async () => {
    pve.configs['/nodes/n1/qemu/112/config'] = { meta: 'ctime=9', scsi0: 'gold:vm-112-disk-0,size=8G' }
    expect(await kept({ vmid: '112', overwritten: { node: 'n1', type: 'qemu' } })).toEqual({ cpulimit: '1' })
  })

  it('are the ones of the guest the backup was taken from, for a new guest', async () => {
    expect(await kept()).toEqual({ cpulimit: '1' })
  })

  it('stay the ones of the backup when that guest is gone, another one, or another tenant\'s', async () => {
    h.bound.mockResolvedValue({ id: 'b1' })
    const archive = PBS.replace('999', '111')
    expect(await kept({ archive })).toEqual({ cpulimit: '1' })
    pve.configs['/nodes/n1/qemu/111/config'].meta = 'ctime=5'
    expect(await kept({ archive })).toBeUndefined()
    pve.resources = [{ type: 'qemu', vmid: 111, node: 'n1', pool: 'other' }]
    expect(await kept({ archive })).toBeUndefined()
    expect(await kept({ archive: PBS })).toBeUndefined()
  })

  it('503 when the guest of the backup cannot be read', async () => {
    h.bound.mockResolvedValue({ id: 'b1' })
    pve.resources = null as any
    expect(await kept({ archive: PBS })).toBe(503)
    expect(h.reserve).not.toHaveBeenCalled()
  })
})
