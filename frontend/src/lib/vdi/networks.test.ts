/**
 * roadmap#285: the networks a pool's desktops live in. The portal dials an
 * address the guest reports, so what an admin may declare is bounded: a vDC
 * pool stays inside its vDC, a provider pool never holds an address of the
 * infrastructure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const allowList = vi.hoisted(() => vi.fn(async () => null as { networks: string[] } | null))
const vnets = vi.hoisted(() => vi.fn<(args: any) => Promise<any[]>>())
const connections = vi.hoisted(() => vi.fn<(args: any) => Promise<any[]>>())
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdcVnet: { findMany: vnets }, connection: { findMany: connections }, vdiTenantNetworks: { findUnique: allowList } } }))
const infrastructure = vi.hoisted(() => vi.fn<(tenantIds?: string[]) => Promise<Set<string>>>())
vi.mock('@/lib/guestFileRestore/guestAddresses', async (io) => ({
  ...(await io<typeof import('@/lib/guestFileRestore/guestAddresses')>()),
  infrastructureAddresses: infrastructure,
}))

import { _impl } from '@/lib/guestFileRestore/guestAddresses'

import { checkPoolNetworks, networkContains, normalizeNetwork, tenantAllowsAddress, vdcNetworks } from './networks'

beforeEach(() => {
  vnets.mockReset().mockResolvedValue([])
  connections.mockReset().mockResolvedValue([])
  infrastructure.mockReset().mockResolvedValue(new Set(['127.0.0.1', '0:0:0:0:0:0:0:1', '10.42.0.101', '2001:db8:0:0:0:0:0:5']))
})

describe('normalizeNetwork', () => {
  it.each([
    ['10.42.0.230/27', '10.42.0.224/27'],
    [' 10.42.0.224/27 ', '10.42.0.224/27'],
    ['10.42.0.7/32', '10.42.0.7/32'],
    ['10.0.0.1/0', '0.0.0.0/0'],
    ['2001:DB8:0:1::42/64', '2001:db8:0:1::/64'],
    ['2001:db8::1/128', '2001:db8::1/128'],
    ['::1/0', '::/0'],
    ['::ffff:10.42.0.230/123', '10.42.0.224/27'],
  ])('%s -> %s', (cidr, network) => expect(normalizeNetwork(cidr)).toBe(network))

  it.each(['10.0.0.0', '10.0.0.0/33', 'x/8', '', '/8', '10.0.0.0/', '10.0.0.0/8/9', '10.0.0.0/08', '2001:db8::/129', 'fe80::1%eth0/64', '::ffff:10.0.0.0/64'])(
    'refuses %j', cidr => expect(normalizeNetwork(cidr)).toBeNull(),
  )
})

describe('networkContains', () => {
  it.each([
    ['10.42.0.224/27', '10.42.0.230', true],
    ['10.42.0.224/27', '::ffff:10.42.0.230', true],
    ['10.42.0.224/27', '10.42.0.101', false],
    ['10.42.0.224/27', '::ffff:10.42.0.101', false],
    ['10.42.0.0/24', '10.42.0.224/27', true],
    ['10.42.0.224/27', '10.42.0.0/24', false],
    ['2001:db8::/48', '2001:db8:0:1::9', true],
    ['2001:db8::/48', '2001:db8:1::9', false],
    ['0.0.0.0/0', '2001:db8::1', false],
    ['::/0', '10.0.0.1', false],
    ['::/0', '::ffff:10.0.0.1', false],
    ['10.42.0.0/24', 'pve1', false],
    ['nope', '10.42.0.1', false],
  ])('%s holds %s: %s', (network, inner, held) => expect(networkContains(network, inner)).toBe(held))
})

describe('vdcNetworks', () => {
  it('gives the subnets of each vDC, those of its stretched networks included, once each', async () => {
    vnets.mockResolvedValue([
      { vdcId: 'v1', subnet: { cidr: '10.7.0.1/24' }, tenantNetworkMember: null },
      { vdcId: 'v1', subnet: { cidr: '10.8.0.0/24' }, tenantNetworkMember: { tenantNetwork: { subnet: { cidr: '10.8.0.0/24' } } } },
      { vdcId: 'v1', subnet: null, tenantNetworkMember: { tenantNetwork: { subnet: { cidr: '10.9.0.0/24' } } } },
      { vdcId: 'v2', subnet: null, tenantNetworkMember: null },
    ])
    const byVdc = await vdcNetworks(['v1', 'v2'])
    expect(byVdc.get('v1')).toEqual(['10.7.0.0/24', '10.8.0.0/24', '10.9.0.0/24'])
    expect(byVdc.get('v2')).toEqual([])
  })
})

describe('checkPoolNetworks of a provider pool', () => {
  const check = (...networks: string[]) => checkPoolNetworks({ networks, vdcId: null, tenantId: 'default' })

  it('normalises the networks and drops doubles', async () => {
    expect(await check('10.42.0.230/27', '10.42.0.224/27', '2001:db8:1::/64')).toEqual({ ok: true, networks: ['10.42.0.224/27', '2001:db8:1::/64'] })
  })

  it.each([
    ['network_invalid', ['10.42.0.224/27', 'nope']],
    ['network_too_wide', ['10.0.0.0/8']],
    ['network_too_wide', ['172.16.0.0/15']],
    ['network_too_wide', ['2001:db8::/47']],
    ['network_contains_infrastructure', ['10.42.0.0/24']],
    ['network_contains_infrastructure', ['2001:db8::/64']],
  ])('%s for %j', async (code, networks) => expect(await check(...networks)).toEqual({ ok: false, code }))

  it('takes an empty list, without reading the infrastructure', async () => {
    expect(await check()).toEqual({ ok: true, networks: [] })
    expect(infrastructure).not.toHaveBeenCalled()
  })

  it('accepts exactly a /16 and a /48', async () => {
    expect(await check('172.16.0.0/16', '2001:db8:1::/48')).toMatchObject({ ok: true })
  })

  it('ignores the loopback addresses of ProxCenter itself', async () => {
    infrastructure.mockResolvedValue(new Set(['127.0.0.1', '0:0:0:0:0:0:0:1']))
    expect(await check('::/64')).toMatchObject({ ok: true })
  })

  it('is compared with the provider only, not with the clusters of the tenants', async () => {
    expect(await check('10.43.0.0/24')).toMatchObject({ ok: true })
    expect(infrastructure).toHaveBeenCalledExactlyOnceWith(['default'])
  })

  it('refuses when the addresses of the infrastructure cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    infrastructure.mockRejectedValue(new Error('db down'))
    expect(await check('10.42.0.224/27')).toEqual({ ok: false, code: 'inventory_unavailable' })
  })
})

describe('checkPoolNetworks of a tenant with its own clusters', () => {
  const check = (...networks: string[]) => checkPoolNetworks({ networks, vdcId: null, tenantId: 'own' })
  beforeEach(() => {
    _impl.resolve = async name => (name === 'own-pve' ? ['10.60.0.5'] : [])
    connections.mockResolvedValue([
      { baseUrl: 'https://own-pve:8006', hosts: [{ ip: '10.60.0.6', sshAddress: '10.61.0.6' }, { ip: null, sshAddress: '10.61.0.7' }, { ip: null, sshAddress: null }] },
      { baseUrl: 'https://[2001:db8:9::5]:8006', hosts: [] },
      { baseUrl: 'https://gone.example:8006', hosts: [] },
      { baseUrl: 'not a url', hosts: [] },
    ])
  })

  it('refuses the addresses of its own clusters and nodes, names resolved', async () => {
    for (const own of ['10.60.0.5/32', '10.60.0.6/32', '10.61.0.6/32', '10.61.0.7/32', '10.60.0.0/24', '2001:db8:9::/64']) {
      expect(await check(own)).toEqual({ ok: false, code: 'network_contains_infrastructure' })
    }
    expect(connections.mock.calls[0][0].where).toEqual({ tenantId: 'own' })
  })

  it('never answers from the addresses of the provider', async () => {
    expect(await check('10.42.0.101/32', '10.42.0.0/24')).toMatchObject({ ok: true })
    expect(infrastructure).not.toHaveBeenCalled()
  })

  it('keeps the width limit, and refuses when its connections cannot be read', async () => {
    expect(await check('10.0.0.0/8')).toEqual({ ok: false, code: 'network_too_wide' })
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    connections.mockRejectedValue(new Error('db down'))
    expect(await check('10.61.0.0/24')).toEqual({ ok: false, code: 'inventory_unavailable' })
  })
})

describe('checkPoolNetworks of a vDC pool', () => {
  const check = (...networks: string[]) => checkPoolNetworks({ networks, vdcId: 'v1', tenantId: 'msp' })
  beforeEach(() => vnets.mockResolvedValue([{ vdcId: 'v1', subnet: { cidr: '10.42.0.0/24' }, tenantNetworkMember: null }]))

  it('accepts a subnet of the vDC or a part of it', async () => {
    expect(await check('10.42.0.0/24', '10.42.0.224/27')).toEqual({ ok: true, networks: ['10.42.0.0/24', '10.42.0.224/27'] })
  })

  it('refuses a network outside or wider than the subnets', async () => {
    expect(await check('10.42.1.0/24')).toEqual({ ok: false, code: 'network_outside_vdc' })
    expect(await check('10.42.0.0/23')).toEqual({ ok: false, code: 'network_outside_vdc' })
  })

  it('keeps the width limit whatever the subnets: a tenant creates them as wide as it likes', async () => {
    vnets.mockResolvedValue(['0.0.0.0/0', '::/0'].map(cidr => ({ vdcId: 'v1', subnet: { cidr }, tenantNetworkMember: null })))
    for (const wide of ['0.0.0.0/0', '10.0.0.0/8', '172.16.0.0/15', '::/0', '2001:db8::/47']) {
      expect(await check(wide), wide).toEqual({ ok: false, code: 'network_too_wide' })
    }
    expect(await check('172.16.0.0/16', '2001:db8::/48')).toMatchObject({ ok: true })
  })

  it('never answers from the addresses of the provider: a tenant picks its subnets and could search them', async () => {
    expect(await check('10.42.0.101/32')).toMatchObject({ ok: true })
    expect(await check('10.43.0.101/32')).toEqual({ ok: false, code: 'network_outside_vdc' })
    expect(infrastructure).not.toHaveBeenCalled()
  })
})

describe('tenantAllowsAddress', () => {
  beforeEach(() => { allowList.mockReset().mockResolvedValue({ networks: ['10.42.0.0/24', '2001:db8:5::/64'] }) })

  it('lets the provider dial anything, without reading a list', async () => {
    expect(await tenantAllowsAddress('default', '192.0.2.1')).toBe(true)
    expect(allowList).not.toHaveBeenCalled()
  })

  it('accepts an address inside the list of the tenant, an IPv4-mapped one as its IPv4', async () => {
    for (const address of ['10.42.0.7', '::ffff:10.42.0.7', '::ffff:a2a:7', '2001:db8:5::1']) {
      expect(await tenantAllowsAddress('msp', address), address).toBe(true)
    }
    expect(allowList.mock.calls[0]).toEqual([{ where: { tenantId: 'msp' } }])
  })

  it('refuses an address outside it, or no address at all', async () => {
    for (const address of ['10.43.0.7', '::ffff:10.43.0.7', '2001:db8:6::1', '10.42.0.0/16', 'host.example', '']) {
      expect(await tenantAllowsAddress('msp', address), address).toBe(false)
    }
  })

  it.each([[null], [{ networks: [] }]])('refuses everything to a tenant whose list is %j', async (row) => {
    allowList.mockResolvedValue(row)
    expect(await tenantAllowsAddress('msp', '10.42.0.7')).toBe(false)
  })

  it('allows nothing it cannot read', async () => {
    allowList.mockRejectedValue(new Error('db down'))
    await expect(tenantAllowsAddress('msp', '10.42.0.7')).rejects.toThrow('db down')
  })
})
