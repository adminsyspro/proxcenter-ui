import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildLicenseTableRows, computePerTenantRollup } from './view'

// The fixtures expire in 2027: read them on a fixed day, not on today's date.
beforeAll(() => {
  vi.useFakeTimers({ now: new Date('2026-09-30T12:00:00Z'), toFake: ['Date'] })
})
afterAll(() => {
  vi.useRealTimers()
})

const status = {
  license_id: 'PRIMARY-1',
  expires_at: '2027-03-23T00:00:00Z',
  customer: { name: 'Acme Corp' },
  node_status: {
    current_nodes: 18,
    max_nodes: 23,
    per_license: [
      { license_id: 'PRIMARY-1', max_nodes: 10, used_nodes: 10, is_primary: true, connections: ['c-pool'] },
      { license_id: 'LIC-A', max_nodes: 8, used_nodes: 8, connections: ['c-a'] },
      { license_id: 'LIC-B', max_nodes: 12, used_nodes: 5, connections: ['c-b'] },
    ],
  },
}
const imports = [
  { id: 'imp-a', license_id: 'LIC-A', edition: 'enterprise', max_nodes: 8, cluster_uuid: 'cluster-a', expires_at: '2027-03-23T00:00:00Z', state: 'active', connection_ids: ['c-a'], customer: 'Client A' },
  { id: 'imp-b', license_id: 'LIC-B', edition: 'enterprise', max_nodes: 12, cluster_uuid: null, expires_at: '2027-06-30T00:00:00Z', state: 'active', connection_ids: ['c-b'], customer: 'Client B' },
]

describe('buildLicenseTableRows', () => {
  it('emits a primary row + one row per import, joining used/max from per_license', () => {
    const rows = buildLicenseTableRows(status as any, imports as any)
    expect(rows).toHaveLength(3)
    const primary = rows.find(r => r.role === 'primary')!
    expect(primary.rowId).toBe('primary')
    expect(primary.licenseId).toBe('PRIMARY-1')
    expect(primary.usedNodes).toBe(10)
    expect(primary.maxNodes).toBe(10)
    expect(primary.expiresAt).toBe('2027-03-23T00:00:00Z')
    expect(primary.licensedTo).toBe('Acme Corp')

    const a = rows.find(r => r.licenseId === 'LIC-A')!
    expect(a.role).toBe('import')
    expect(a.rowId).toBe('imp-a')
    expect(a.usedNodes).toBe(8)
    expect(a.maxNodes).toBe(8)
    expect(a.clusterUuid).toBe('cluster-a')
    expect(a.expiresAt).toBe('2027-03-23T00:00:00Z')
    expect(a.connectionIds).toEqual(['c-a'])
    expect(a.licensedTo).toBe('Client A')
  })

  it('prefers customer.company over name for the primary licensed-to', () => {
    const s = {
      license_id: 'P',
      customer: { name: 'Jean Dupont', company: 'Acme Corp' },
      node_status: { per_license: [{ license_id: 'P', max_nodes: 5, used_nodes: 1, is_primary: true }] },
    }
    const rows = buildLicenseTableRows(s as any, [])
    expect(rows[0].licensedTo).toBe('Acme Corp')
  })

  it('returns empty when there is no node_status (feature off)', () => {
    expect(buildLicenseTableRows({} as any, [])).toEqual([])
  })

  it('lists the imports with their state even without node_status (Community, or an import standing in)', () => {
    const now = Date.parse('2026-09-30T12:00:00Z')
    const rows = buildLicenseTableRows({ licensed: false } as any, [
      { id: 'imp-old', license_id: 'I8', edition: 'enterprise', max_nodes: 4, cluster_uuid: null, expires_at: '2026-01-01T00:00:00Z', state: 'active', connection_ids: [] },
      { id: 'imp-b', license_id: 'I9', edition: 'enterprise', max_nodes: 4, cluster_uuid: null, expires_at: '2027-01-01T00:00:00Z', state: 'active', connection_ids: [], binding_error: 'license I9 is bound to install fp-B' },
      { id: 'imp-ok', license_id: 'I10', edition: 'enterprise', max_nodes: 4, cluster_uuid: null, expires_at: '2027-01-01T00:00:00Z', state: 'active', connection_ids: [] },
    ] as any, now)
    expect(rows.map(r => [r.rowId, r.role, r.state, r.usedNodes])).toEqual([
      ['imp-old', 'import', 'expired', 0], ['imp-b', 'import', 'invalid', 0], ['imp-ok', 'import', 'active', 0],
    ])
    expect(rows.some(r => r.role === 'primary')).toBe(false)
  })

  it('lists an import that has no per_license entry (e.g. inert/expired) with 0 used', () => {
    const rows = buildLicenseTableRows(
      { node_status: { per_license: [{ license_id: 'PRIMARY-1', max_nodes: 10, used_nodes: 0, is_primary: true }] }, license_id: 'PRIMARY-1' } as any,
      [{ id: 'imp-x', license_id: 'LIC-X', edition: 'enterprise', max_nodes: 5, cluster_uuid: null, expires_at: '2020-01-01T00:00:00Z', state: 'active', connection_ids: [] }] as any,
    )
    const x = rows.find(r => r.licenseId === 'LIC-X')!
    expect(x.usedNodes).toBe(0)
    expect(x.maxNodes).toBe(5)
  })
})

describe('option license rows', () => {
  const status = {
    license_id: 'PRIM',
    customer: { name: 'ACME' },
    node_status: {
      per_license: [{ license_id: 'PRIM', max_nodes: 10, used_nodes: 3, is_primary: true }],
    },
  }
  const optionImport = {
    id: 'row-opt',
    license_id: 'lic-opt',
    edition: 'community',
    max_nodes: 0,
    cluster_uuid: null,
    expires_at: '2027-01-01T00:00:00Z',
    state: 'active',
    connection_ids: [],
    type: 'option' as const,
    capabilities: ['control_plane_ha'],
  }

  it('maps an option import to role=option, never unlimited, with capabilities', () => {
    const rows = buildLicenseTableRows(status, [optionImport])
    const opt = rows.find(r => r.rowId === 'row-opt')!
    expect(opt.role).toBe('option')
    expect(opt.unlimited).toBe(false)
    expect(opt.maxNodes).toBe(0)
    expect(opt.capabilities).toEqual(['control_plane_ha'])
  })

  it('carries the quantities of an option key (K8S nodes), {} when it has none', () => {
    const rows = buildLicenseTableRows(status, [
      { ...optionImport, id: 'row-k8s', capabilities: ['kubernetes'], quantities: { kubernetes: 20 } },
      optionImport,
    ])
    expect(rows.find(r => r.rowId === 'row-k8s')!.quantities).toEqual({ kubernetes: 20 })
    expect(rows.find(r => r.rowId === 'row-opt')!.quantities).toEqual({})
  })

  it('carries the series and issue date of a key, so a replaced key of a series can be told', () => {
    const rows = buildLicenseTableRows(status, [{ ...optionImport, id: 'row-k8s', capabilities: ['kubernetes'], series: 'sub_1', issued_at: '2026-06-01T00:00:00Z' }])
    expect(rows.find(r => r.rowId === 'row-k8s')).toMatchObject({ series: 'sub_1', issuedAt: '2026-06-01T00:00:00Z' })
  })

  it('keeps a plain edition import (max_nodes > 0) as role=import', () => {
    const rows = buildLicenseTableRows(status, [
      { ...optionImport, id: 'row-ed', type: 'edition', capabilities: [], max_nodes: 5 },
    ])
    expect(rows.find(r => r.rowId === 'row-ed')!.role).toBe('import')
  })

  it('keeps a legacy import without type as role=import', () => {
    const { type: _t, capabilities: _c, ...legacy } = optionImport
    const rows = buildLicenseTableRows(status, [{ ...legacy, max_nodes: 5 } as any])
    expect(rows.find(r => r.rowId === 'row-opt')!.role).toBe('import')
  })
})

describe('computePerTenantRollup', () => {
  it('groups non-primary licenses under their connections owning tenant', () => {
    const connToTenant = { 'c-a': 'tenant-a', 'c-b': 'tenant-b', 'c-pool': 'default' }
    const rows = computePerTenantRollup(status.node_status.per_license as any, connToTenant, { 'tenant-a': 'Client A', 'tenant-b': 'Client B' })
    expect(rows).toHaveLength(2)
    const a = rows.find(r => r.tenantId === 'tenant-a')!
    expect(a.tenantName).toBe('Client A')
    expect(a.usedNodes).toBe(8)
    expect(a.maxNodes).toBe(8)
    expect(a.licenseIds).toEqual(['LIC-A'])
    const b = rows.find(r => r.tenantId === 'tenant-b')!
    expect(b.usedNodes).toBe(5)
    expect(b.maxNodes).toBe(12)
  })

  it('marks unlimited and skips the primary', () => {
    const perLicense = [
      { license_id: 'P', is_primary: true, max_nodes: 0, used_nodes: 3, connections: ['c-pool'] },
      { license_id: 'U', max_nodes: 0, unlimited: true, used_nodes: 99, connections: ['c-a'] },
    ]
    const rows = computePerTenantRollup(perLicense as any, { 'c-a': 'tenant-a', 'c-pool': 'default' }, {})
    expect(rows).toHaveLength(1)
    expect(rows[0].unlimited).toBe(true)
    expect(rows[0].usedNodes).toBe(99)
  })
})

describe('per-license overflow (roadmap#58)', () => {
  const imp = (id: string, licenseId: string, over: Record<string, unknown> = {}) => ({
    id, license_id: licenseId, edition: 'enterprise', max_nodes: 10, cluster_uuid: null, expires_at: '2027-01-01T00:00:00Z', state: 'active', connection_ids: [], ...over,
  })

  it('reads a license carrying more nodes than it allows as exceeded, whatever the fleet total says', () => {
    const s = {
      license_id: 'P',
      node_status: {
        current_nodes: 16, max_nodes: 20, exceeded: false,
        per_license: [
          { license_id: 'P', max_nodes: 10, used_nodes: 16, is_primary: true, exceeded: true, connections: ['c-a'] },
          { license_id: 'I1', max_nodes: 10, used_nodes: 0, exceeded: false },
        ],
      },
    }
    const rows = buildLicenseTableRows(s as any, [imp('imp-1', 'I1')] as any)
    expect(rows[0]).toMatchObject({ role: 'primary', usedNodes: 16, maxNodes: 10, state: 'exceeded', exceeded: true })
    expect(rows[1]).toMatchObject({ role: 'import', state: 'active', exceeded: false })
  })

  it('marks an exceeded import, and lets expired or invalid win over it', () => {
    const now = Date.parse('2026-09-30T12:00:00Z')
    const s = {
      license_id: 'P',
      node_status: {
        per_license: [
          { license_id: 'P', max_nodes: 10, used_nodes: 4, is_primary: true },
          { license_id: 'I1', max_nodes: 10, used_nodes: 12, exceeded: true },
          { license_id: 'I2', max_nodes: 10, used_nodes: 12, exceeded: true },
          { license_id: 'I3', max_nodes: 10, used_nodes: 12, exceeded: true },
        ],
      },
    }
    const rows = buildLicenseTableRows(s as any, [
      imp('imp-1', 'I1'),
      imp('imp-2', 'I2', { expires_at: '2026-01-01T00:00:00Z' }),
      imp('imp-3', 'I3', { binding_error: 'bound elsewhere' }),
    ] as any, now)
    expect(rows.map(r => [r.licenseId, r.state, r.exceeded])).toEqual([
      ['P', 'active', false], ['I1', 'exceeded', true], ['I2', 'expired', true], ['I3', 'invalid', true],
    ])
  })
})
