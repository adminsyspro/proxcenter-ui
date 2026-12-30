import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
const k8s = vi.hoisted(() => ({ parts: async () => [{ id: 'k1', name: 'prod', count: 6 }, { id: 'k2', name: 'test', count: 3 }] }))
vi.mock('@/lib/k8s/license/nodeUsage', () => ({ k8sNodesByCluster: () => k8s.parts(), k8sNodeUsage: async () => (await k8s.parts()).reduce((n, p) => n + p.count, 0) }))

const { _impl } = await import('@/lib/auth/requireEnterprise')
const { licenceUsage } = await import('./read')
const { sampleLicenseUsage } = await import('./sampler')
const { rowScope } = await import('./scope')
const { growthRefusal, licenceViewFor, readVdiLicence } = await import('@/lib/vdi/licence')

const until = '2099-01-01T00:00:00Z'
const licence = (over: Record<string, unknown> = {}) => vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({
  enterprise: true, edition: 'enterprise', licensed: true, expired: false, features: [], options: ['kubernetes', 'vdi'], optionQuantities: { kubernetes: 20, vdi: 2 },
  optionTerms: { vdi: { quantity: 2, until } }, resolved: true,
  nodeLicenses: [
    { license_id: 'prim', is_primary: true, max_nodes: 8, used_nodes: 7, connections: ['c-a', 'c-b'], connection_nodes: { 'c-a': 3, 'c-b': 4 } },
    { license_id: 'msp-2026', series: 'msp', max_nodes: 0, unlimited: true, used_nodes: 2, connections: ['c-c'], connection_nodes: { 'c-c': 2 } },
  ], ...over,
})
const overFor = (days: number, peak: number, licensed: number | null = 2) => prismaTest.licenseUsageDay.createMany({ data: Array.from({ length: days }, (_, i) => ({ kind: 'vdi', scope: '', day: new Date(new Date(new Date().toISOString().slice(0, 10)).getTime() - (i + 1) * 86_400_000), peak, licensed })) })

beforeEach(async () => {
  await truncate(['license_usage_days', 'license_usage_peaks', 'vdi_sessions', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
  for (const [id, name] of [['c-a', 'PVE-DR'], ['c-b', 'PVE-PROD'], ['c-c', 'Client']]) {
    await prismaTest.$transaction([
      prismaTest.connection.upsert({ where: { id }, update: { name }, create: { id, name, type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.upsert({ where: { connectionId: id }, update: {}, create: { connectionId: id } }),
    ])
  }
})
afterEach(() => { vi.restoreAllMocks() })

describe('licenceUsage', () => {
  it('shows of a Proxmox licence its own clusters and total only', async () => {
    licence()
    await sampleLicenseUsage()
    expect(await licenceUsage('proxmox', 'primary')).toMatchObject({ now: 7, licensed: 8, highest: { peak: 7 }, parts: [{ name: 'PVE-PROD', count: 4 }, { name: 'PVE-DR', count: 3 }] })
    expect(await licenceUsage('proxmox', 'msp')).toMatchObject({ now: 2, licensed: null, highest: { peak: 2 }, parts: [{ name: 'Client', count: 2 }] })
    expect(await licenceUsage('proxmox', 'msp-2026')).toBeNull()
    expect(rowScope({ role: 'import', series: 'msp', licenseId: 'msp-2026' })).toBe('msp')
    expect(rowScope({ role: 'primary', series: 'x', licenseId: 'prim' })).toBe('primary')
  })
  it('shows the Kubernetes nodes by cluster, with the option only', async () => {
    licence()
    expect(await licenceUsage('kubernetes', '')).toMatchObject({ now: 9, licensed: 20, parts: [{ name: 'prod', count: 6 }, { name: 'test', count: 3 }] })
    licence({ options: ['vdi'] })
    expect(await licenceUsage('kubernetes', '')).toBeNull()
  })
  it('shows the people connected by tenant, and what the licence says of them', async () => {
    licence()
    await prismaTest.tenant.upsert({ where: { id: 'msp' }, update: { name: 'MSP' }, create: { id: 'msp', name: 'MSP', slug: 'msp', operatingModel: 'iaas', createdAt: new Date(), updatedAt: new Date() } })
    await prismaTest.vdiPool.create({ data: { id: 'p1', tenantId: 'default', connectionId: 'c-a', name: 'p', templateVmid: 1, templateNode: 'n', namePattern: 'v-{n}', minSize: 1, maxSize: 3, spareCount: 0 } })
    for (const [i, [user, tenantId]] of [['alice', 'default'], ['bob', 'msp'], ['carol', 'msp'], ['dave', 'msp']].entries()) {
      await prismaTest.vdiRealm.upsert({ where: { id: `r-${tenantId}` }, update: {}, create: { id: `r-${tenantId}`, tenantId, kind: 'ldap', name: tenantId } })
      await prismaTest.vdiUser.create({ data: { id: user, realmId: `r-${tenantId}`, tenantId, subject: user, email: `${user}@x.test` } })
      await prismaTest.vdiDesktop.create({ data: { id: `d${i}`, poolId: 'p1', vmid: 100 + i, node: 'n', name: `d${i}`, state: 'in_use' } })
      for (const s of [1, 2]) await prismaTest.vdiSession.create({ data: { id: `${user}${s}`, desktopId: `d${i}`, vdiUserId: user, protocol: 'rdp', endedAt: user === 'dave' ? new Date() : null } })
    }
    expect(await licenceUsage('vdi', '')).toMatchObject({ now: 3, licensed: 2, parts: [{ id: 'msp', name: 'MSP', count: 2 }, { id: 'default', count: 1 }], vdi: { level: 'over', growthRefused: null, term: 'running' } })
    const now = (await readVdiLicence())!
    expect(licenceViewFor(true, now)).toMatchObject({ now: 3, licensed: 2 })
    expect(licenceViewFor(false, now)).toEqual({ provider: false, over: true })
  })
})

describe('the hourly reading', () => {
  it('keeps what it can when one count fails', async () => {
    licence()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { parts } = k8s
    k8s.parts = async () => { throw new Error('an orchestrator table is missing') }
    await sampleLicenseUsage()
    k8s.parts = parts
    const kept = await prismaTest.licenseUsageDay.findMany({ orderBy: [{ kind: 'asc' }, { scope: 'asc' }] })
    expect(kept.map(d => [d.kind, d.scope, d.peak])).toEqual([['proxmox', 'msp', 2], ['proxmox', 'primary', 7], ['vdi', '', 0]])
  })
  it('counts a cluster that is not reached any more with its last count, in the licence it is in', async () => {
    const answers = (first: Record<string, number>, second: Record<string, number>) => licence({ nodeLicenses: [
      { license_id: 'prim', is_primary: true, max_nodes: 8, connection_nodes: first }, { license_id: 'msp-2026', series: 'msp', max_nodes: 0, connection_nodes: second },
    ].map(l => ({ ...l, connections: Object.keys(l.connection_nodes), used_nodes: Object.values(l.connection_nodes).reduce((a, b) => a + b, 0) })) })
    const kept = async () => { await prismaTest.licenseUsageDay.deleteMany({ where: { kind: 'proxmox' } }); await sampleLicenseUsage(); return Object.fromEntries((await prismaTest.licenseUsageDay.findMany({ where: { kind: 'proxmox' } })).map(d => [d.scope, d.peak])) }
    await prismaTest.setting.deleteMany({ where: { key: 'license.node_counts' } })
    answers({ 'c-a': 3 }, { 'c-c': 2 })
    expect(await kept()).toEqual({ primary: 3, msp: 2 }) // c-b never answered: nothing is known of it
    answers({ 'c-a': 3, 'c-b': 4 }, { 'c-c': 2 })
    expect(await kept()).toEqual({ primary: 7, msp: 2 })
    await prismaTest.license.create({ data: { id: 'row', licenseId: 'msp-2026', blob: 'x', edition: 'enterprise', maxNodes: 0, expiresAt: new Date(until), installFingerprint: '', mappings: { create: { connectionId: 'c-c' } } } })
    answers({ 'c-a': 3 }, {})
    expect(await kept()).toEqual({ primary: 7, msp: 2 })
    await prismaTest.connection.update({ where: { id: 'c-b' }, data: { licenseExcluded: true } })
    expect(await kept()).toEqual({ primary: 3, msp: 2 })
    await prismaTest.connection.update({ where: { id: 'c-b' }, data: { licenseExcluded: false } })
    expect(await kept()).toEqual({ primary: 3, msp: 2 })
    await prismaTest.license.deleteMany({ where: { id: 'row' } })
  })
  it('keeps the largest quantity licensed in the day', async () => {
    licence()
    await sampleLicenseUsage()
    const quantity = async () => (await prismaTest.licenseUsageDay.findFirst({ where: { kind: 'vdi' } }))?.licensed
    expect(await quantity()).toBe(2)
    for (const [n, largest] of [[5, 5], [1, 5]]) {
      licence({ optionTerms: { vdi: { quantity: n, until } } })
      await sampleLicenseUsage()
      expect(await quantity()).toBe(largest)
    }
  })
  it('writes nothing for what the installation does not hold, or when the licence cannot be read', async () => {
    licence({ options: [], optionTerms: undefined, nodeLicenses: undefined, licensed: false, resolved: false })
    await sampleLicenseUsage()
    expect(await prismaTest.licenseUsageDay.count()).toBe(0)
  })
})

describe('growthRefusal', () => {
  const code = async () => { const res = await growthRefusal(); return res && [res.status, (await res.json()).error] }
  it('refuses after ten days over, until the licence is large enough', async () => {
    await overFor(9, 3)
    licence()
    expect(await code()).toBeNull()
    await prismaTest.licenseUsageDay.deleteMany({})
    await overFor(10, 3)
    expect(await code()).toEqual([403, 'licence_over'])
    licence({ optionTerms: { vdi: { quantity: 3, until } } })
    expect(await code()).toBeNull()
  })
  it('does not refuse for days that a larger licence covered', async () => {
    await overFor(20, 3, 50)
    licence()
    expect(await code()).toBeNull()
  })
  it('refuses thirty days after the end', async () => {
    licence({ optionTerms: { vdi: { quantity: 2, until: '2020-01-01T00:00:00Z' } } })
    expect(await code()).toEqual([403, 'licence_ended'])
  })
  it('refuses nothing when nothing says what is held, nor for a key without a quantity', async () => {
    await overFor(20, 300)
    licence({ options: [], optionTerms: undefined, licensed: false, resolved: false })
    expect(await code()).toBeNull()
    licence({ optionTerms: { vdi: { quantity: 0, until } } })
    expect(await code()).toBeNull()
  })
})
