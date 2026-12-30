import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ getId: vi.fn(), remove: vi.fn(), conn: vi.fn(), pve: vi.fn() }))
vi.mock('./repo', () => ({ getCsiIdentity: (...a: unknown[]) => m.getId(...a) }))
vi.mock('./pveIdentity', async o => ({ ...(await o<typeof import('./pveIdentity')>()), removeCsiIdentity: (...a: unknown[]) => m.remove(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.conn(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => m.pve(...a), PveApplicationError: class extends Error {} }))

import { cleanupClusterInfra, clusterCsiVolumes } from './cleanup'
import { csiIdentityCommands } from './pveIdentity'

const identity = { connectionId: 'k', pveUser: 'pxc-csi-lab@pve', tokenId: 'pxc-csi-lab@pve!csi', managed: true, storages: ['ZFS-Pool'], vmids: [101] }
const vol = (name: string) => ({ pv: name, namespace: 'shop', claim: name, size: '1Gi', region: 'pve-prod', zone: 'pve2', storage: 'ZFS-Pool', volume: `vm-9999-${name}` })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.getId.mockResolvedValue(identity)
  m.conn.mockResolvedValue({ id: 'k' })
  m.remove.mockResolvedValue({ removed: ['user pxc-csi-lab@pve'], left: [], commands: [] })
  m.pve.mockResolvedValue(null)
})

describe('cleanupClusterInfra', () => {
  it('destroyed VMs: removes the identity and, when asked, the volumes they left on the storage', async () => {
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: true, volumes: [vol('pvc-1')] })
    expect(out).toEqual({ items: [], commands: [] })
    expect(m.pve.mock.calls[0].slice(1, 3)).toEqual(['/nodes/pve2/storage/ZFS-Pool/content/ZFS-Pool%3Avm-9999-pvc-1', { method: 'DELETE' }])
  })

  it('keeps the volumes unless asked, and says they are left', async () => {
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: false, volumes: [vol('pvc-1')] })
    expect(m.pve).not.toHaveBeenCalled()
    expect(out).toEqual({ items: ['volume ZFS-Pool:vm-9999-pvc-1'], commands: ['pvesm free ZFS-Pool:vm-9999-pvc-1'] })
  })

  it('neither deletes nor writes a command for a volume that is not made of Proxmox identifiers', async () => {
    const crafted = [{ ...vol('pvc-1'), volume: 'vm-9999-x;id' }, { ...vol('pvc-2'), storage: 'a b' }, { ...vol('pvc-3'), zone: 'pve2/../pve1' }]
    for (const deleteVolumes of [true, false]) {
      m.pve.mockClear()
      const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes, volumes: crafted })
      expect(m.pve).not.toHaveBeenCalled()
      expect(out.commands).toEqual([])
    }
  })

  it('deletes only the driver\'s own volumes on the storages the cluster was given: a PersistentVolume can name any volume', async () => {
    // Whoever may create a PersistentVolume writes its handle: the disk of a VM, a template, another storage.
    const foreign = [
      { ...vol('pvc-1'), volume: 'vm-105-disk-0' },
      { ...vol('pvc-2'), volume: 'base-9000-disk-0' },
      { ...vol('pvc-3'), storage: 'local-lvm' },
      { ...vol('pvc-4'), volume: 'vm-9999-disk-0' },
    ]
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: true, volumes: [...foreign, vol('pvc-ok')] })
    // One call: the driver's volume on the cluster's storage.
    expect(m.pve.mock.calls.map(c => c[1])).toEqual(['/nodes/pve2/storage/ZFS-Pool/content/ZFS-Pool%3Avm-9999-pvc-ok'])
    // The others are said, without a command to paste.
    expect(out.items).toEqual(['volume ZFS-Pool:vm-105-disk-0', 'volume ZFS-Pool:base-9000-disk-0', 'volume local-lvm:vm-9999-pvc-3', 'volume ZFS-Pool:vm-9999-disk-0'])
    expect(out.commands).toEqual([])
  })

  it('lists what Proxmox refused, with its command, and goes on (the cluster is deleted anyway)', async () => {
    m.remove.mockResolvedValue({ removed: [], left: ['user pxc-csi-lab@pve'], commands: ['pveum user delete pxc-csi-lab@pve'] })
    m.pve.mockRejectedValueOnce(new Error('403'))
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: true, volumes: [vol('pvc-1'), vol('pvc-2')] })
    expect(out).toEqual({
      items: ['user pxc-csi-lab@pve', 'volume ZFS-Pool:vm-9999-pvc-1'],
      commands: ['pveum user delete pxc-csi-lab@pve', 'pvesm free ZFS-Pool:vm-9999-pvc-1'],
    })
  })

  it('an unregistered cluster still runs: its identity is kept, with the command to remove it later', async () => {
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: false, deleteVolumes: true, volumes: [vol('pvc-1')] })
    expect(m.remove).not.toHaveBeenCalled()
    expect(m.pve).not.toHaveBeenCalled()
    expect(out).toEqual({ items: ['user pxc-csi-lab@pve'], commands: csiIdentityCommands(identity, 'remove') })
  })

  it('a token pasted by hand is the admin\'s to remove; unreadable volumes are said so', async () => {
    m.getId.mockResolvedValue({ ...identity, managed: false })
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: true, volumes: null })
    expect(m.remove).not.toHaveBeenCalled()
    expect(out).toEqual({ items: ['user pxc-csi-lab@pve', 'volumes_unknown'], commands: csiIdentityCommands(identity, 'remove') })
    m.getId.mockResolvedValue(null)
    expect(await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: false, volumes: [] })).toEqual({ items: [], commands: [] })
  })
})

describe('cleanupClusterInfra, what it must still say', () => {
  it('says the volumes may remain when they could not be read, even without asking to delete them', async () => {
    m.getId.mockResolvedValue(null)
    expect(await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: false, volumes: null })).toEqual({ items: ['volumes_unknown'], commands: [] })
  })

  it('gives the commands of the identity when its connection cannot be loaded', async () => {
    m.conn.mockRejectedValue(new Error('connection gone'))
    const out = await cleanupClusterInfra({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: false, volumes: [] })
    expect(out).toEqual({ items: ['user pxc-csi-lab@pve'], commands: csiIdentityCommands(identity, 'remove') })
  })
})

describe('clusterCsiVolumes', () => {
  it('reads nothing from the cluster when its VMs stay', async () => {
    expect(await clusterCsiVolumes('t', 'c', false)).toEqual([])
  })
})
