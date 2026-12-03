import { beforeEach, describe, expect, it, vi } from 'vitest'

const prismaMock = vi.hoisted(() => ({
  vdc: { findMany: vi.fn() },
  sdnVlanZone: { findMany: vi.fn() },
  sdnEvpnZoneMember: { findMany: vi.fn() },
  vdcVnet: { findMany: vi.fn() },
  vdcSharedBridge: { findMany: vi.fn() },
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaMock }))

import { managedMessage, managedVnets, managedZones } from './managed'

beforeEach(() => {
  vi.clearAllMocks()
  prismaMock.vdc.findMany.mockResolvedValue([])
  prismaMock.sdnVlanZone.findMany.mockResolvedValue([])
  prismaMock.sdnEvpnZoneMember.findMany.mockResolvedValue([])
  prismaMock.vdcVnet.findMany.mockResolvedValue([])
  prismaMock.vdcSharedBridge.findMany.mockResolvedValue([])
})

describe('managedZones', () => {
  it('names the vDC, VLAN pool and shared EVPN zones of the connection', async () => {
    prismaMock.vdc.findMany.mockResolvedValue([{ name: 'acme-prod', sdnZoneName: 'acmeprod' }, { name: 'legacy', sdnZoneName: null }])
    prismaMock.sdnVlanZone.findMany.mockResolvedValue([{ zoneName: 'vl1a2b3c', bridge: 'vmbr1' }])
    prismaMock.sdnEvpnZoneMember.findMany.mockResolvedValue([{ zone: { name: 'Backbone', zoneName: 'zevpn' } }])

    const m = await managedZones('conn-1')

    expect([...m.entries()]).toEqual([
      ['acmeprod', { kind: 'vdc', name: 'acme-prod' }],
      ['vl1a2b3c', { kind: 'vlanPool', name: 'vmbr1' }],
      ['zevpn', { kind: 'evpn', name: 'Backbone' }],
    ])
    expect(prismaMock.vdc.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { connectionId: 'conn-1', sdnZoneName: { not: null } } }))
    expect(prismaMock.sdnVlanZone.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { connectionId: 'conn-1' } }))
  })

  it('is empty without any vDC (Community)', async () => {
    expect((await managedZones('conn-1')).size).toBe(0)
  })
})

describe('managedVnets', () => {
  it('lists the vDC VNets, and the provider VNets shared as uplinks', async () => {
    prismaMock.vdcVnet.findMany.mockResolvedValue([{ pveName: 'v1a2b3c4', vdc: { name: 'acme-prod' } }])
    prismaMock.vdcSharedBridge.findMany.mockResolvedValue([
      { bridge: 'vwan', vdc: { name: 'acme-prod' } },
      { bridge: 'vwan', vdc: { name: 'globex' } },
      { bridge: 'vmbr1', vdc: { name: 'globex' } },
    ])

    const m = await managedVnets('conn-1')

    expect(m.get('v1a2b3c4')).toEqual({ kind: 'vdc', name: 'acme-prod' })
    expect(m.get('vwan')).toEqual({ kind: 'sharedUplink', name: 'acme-prod' })
    expect(prismaMock.vdcVnet.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vdc: { connectionId: 'conn-1' } } }))
  })
})

describe('managedMessage', () => {
  it('says where each kind of object is changed', () => {
    expect(managedMessage('zone', 'acmeprod', { kind: 'vdc', name: 'acme-prod' })).toBe('The zone "acmeprod" belongs to the vDC "acme-prod": change it from the vDC.')
    expect(managedMessage('zone', 'vl1', { kind: 'vlanPool', name: 'vmbr1' })).toContain('bridge vmbr1')
    expect(managedMessage('zone', 'zevpn', { kind: 'evpn', name: 'Backbone' })).toContain('EVPN zones')
    expect(managedMessage('VNet', 'vwan', { kind: 'sharedUplink', name: 'globex' })).toContain('remove it from the vDC first')
  })
})
