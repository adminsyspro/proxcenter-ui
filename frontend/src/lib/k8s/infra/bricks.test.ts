import { describe, expect, it } from 'vitest'
import {
  CSI_DRIVER, PXC_CSI_PRIVS, PXC_CSI_ROLE, checkMetallbRange, csiUserOf, csiValues, metallbManifests, parseMetallbRange, storageClassName,
} from './bricks'

describe('Proxmox CSI identity and classes', () => {
  it('names the driver, the role and its five privileges, the user per cluster', () => {
    expect(CSI_DRIVER).toBe('csi.proxmox.sinextra.dev')
    expect(PXC_CSI_ROLE).toBe('PxcCsi')
    expect(PXC_CSI_PRIVS).toEqual(['Datastore.Allocate', 'Datastore.AllocateSpace', 'Datastore.Audit', 'VM.Audit', 'VM.Config.Disk'])
    // The cluster id's tail keeps two clusters of the same name apart.
    expect(csiUserOf('Prod_Cluster.1', 'cmwxyz123456')).toBe('pxc-csi-prod-cluster-1-123456@pve')
    expect(csiUserOf('prod-cluster-1', 'cmwxyz654321')).not.toBe(csiUserOf('Prod_Cluster.1', 'cmwxyz123456'))
    const long = csiUserOf('x'.repeat(80), 'cmwxyz123456')
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long.endsWith('-123456@pve')).toBe(true)
  })

  it('makes one class per storage, a valid Kubernetes name', () => {
    expect(storageClassName('ZFS-Pool')).toBe('proxmox-zfs-pool')
    expect(storageClassName('local_lvm')).toBe('proxmox-local-lvm')
    expect(storageClassName('s'.repeat(80))).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/)
    expect(storageClassName('s'.repeat(80)).length).toBeLessThanOrEqual(63)
  })

  it('builds the chart values: one cluster entry, a class per storage, a single default', () => {
    const v = csiValues({ url: 'https://10.42.0.101:8006/api2/json', insecure: true, tokenId: 'pxc-csi-a@pve!csi', secret: 's3cret', region: 'pve-prod', storages: ['ZFS-Pool', 'ceph'], defaultStorage: 'ceph' }) as any
    expect(v.config.clusters).toEqual([{ url: 'https://10.42.0.101:8006/api2/json', insecure: true, token_id: 'pxc-csi-a@pve!csi', token_secret: 's3cret', region: 'pve-prod' }])
    expect(v.storageClass.map((c: any) => [c.name, c.storage])).toEqual([['proxmox-zfs-pool', 'ZFS-Pool'], ['proxmox-ceph', 'ceph']])
    expect(v.storageClass.filter((c: any) => c.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true').map((c: any) => c.name)).toEqual(['proxmox-ceph'])
    expect((csiValues({ url: 'u', insecure: false, tokenId: 't', secret: 's', region: 'r', storages: ['a'] }) as any).storageClass[0].annotations).toBeUndefined()
  })
})

describe('MetalLB range', () => {
  it('reads a start-end range or a CIDR', () => {
    expect(parseMetallbRange('10.42.0.200-10.42.0.220')).toEqual({ ok: true, first: '10.42.0.200', last: '10.42.0.220', count: 21 })
    expect(parseMetallbRange(' 10.42.0.192/28 ')).toEqual({ ok: true, first: '10.42.0.192', last: '10.42.0.207', count: 16 })
    expect(parseMetallbRange('10.42.0.10-10.42.0.10')).toMatchObject({ ok: true, count: 1 })
  })

  it('refuses what is not a usable IPv4 range, with the reason', () => {
    expect(parseMetallbRange('fe80::1-fe80::9')).toEqual({ ok: false, error: 'not_ipv4' })
    expect(parseMetallbRange('10.42.0.220-10.42.0.200')).toEqual({ ok: false, error: 'reversed' })
    expect(parseMetallbRange('10.42.0.0-10.42.1.0')).toEqual({ ok: false, error: 'too_large' })
    expect(parseMetallbRange('10.42.0.0/23')).toEqual({ ok: false, error: 'too_large' })
    expect(parseMetallbRange('10.42.0.0-10.42.0.255')).toMatchObject({ ok: true, count: 256 })
    for (const bad of ['', 'web', '10.42.0.300-10.42.0.301', '10.42.0.1/33', '10.42.0.1-', '1.2.3.4-5.6.7.8-9.9.9.9']) {
      expect(parseMetallbRange(bad), bad).toMatchObject({ ok: false })
    }
  })

  it('keeps the range inside the subnet and away from the nodes, the API address and the gateway', () => {
    const r = parseMetallbRange('10.42.0.200-10.42.0.210')
    if (!r.ok) throw new Error('range')
    expect(checkMetallbRange(r, { cidr: '10.42.0.0/24', reserved: ['10.42.0.1', '10.42.0.85'] })).toEqual({ ok: true })
    expect(checkMetallbRange(r, { cidr: '10.42.0.0/24', reserved: ['10.42.0.205'] })).toEqual({ ok: false, error: 'reserved', address: '10.42.0.205' })
    expect(checkMetallbRange(r, { cidr: '10.42.1.0/24', reserved: [] })).toEqual({ ok: false, error: 'outside_subnet' })
    const edge = parseMetallbRange('10.42.0.250-10.42.1.4')
    if (!edge.ok) throw new Error('edge')
    expect(checkMetallbRange(edge, { cidr: '10.42.0.0/24', reserved: [] })).toEqual({ ok: false, error: 'outside_subnet' })
    // The node subnet's network and broadcast addresses are never handed out.
    expect(checkMetallbRange({ first: '10.42.0.0', last: '10.42.0.10' }, { cidr: '10.42.0.0/24', reserved: [] })).toEqual({ ok: false, error: 'reserved', address: '10.42.0.0' })
    expect(checkMetallbRange({ first: '10.42.0.250', last: '10.42.0.255' }, { cidr: '10.42.0.0/24', reserved: [] })).toEqual({ ok: false, error: 'reserved', address: '10.42.0.255' })
    expect(checkMetallbRange({ first: '10.42.0.192', last: '10.42.0.207' }, { cidr: '10.42.0.0/24', reserved: [] })).toEqual({ ok: true })
  })

  it('declares the pool and its layer 2 announcement', () => {
    const r = parseMetallbRange('10.42.0.200-10.42.0.210')
    if (!r.ok) throw new Error('range')
    const docs = metallbManifests(r)
    expect(docs).toHaveLength(2)
    expect(docs[0]).toContain('kind: IPAddressPool')
    expect(docs[0]).toContain('- 10.42.0.200-10.42.0.210')
    expect(docs[0]).toContain('namespace: metallb-system')
    expect(docs[1]).toContain('kind: L2Advertisement')
  })
})
