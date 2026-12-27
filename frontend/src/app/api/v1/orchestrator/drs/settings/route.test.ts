// The DRS settings are one set for the whole fleet.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  providerAdmin: vi.fn(),
  wholeFleet: vi.fn(),
  client: { get: vi.fn(), put: vi.fn() },
}))

vi.mock('@/lib/rbac', () => ({ checkPermission: m.checkPermission, PERMISSIONS: { AUTOMATION_VIEW: 'automation.view', AUTOMATION_MANAGE: 'automation.manage' } }))
vi.mock('@/lib/tenant/providerGuard', () => ({ requireProviderAdmin: m.providerAdmin }))
vi.mock('@/lib/orchestrator/drsRuleScope', () => ({ seesUnboundDrsRules: m.wholeFleet, drsConnectionIds: async () => new Set(['c1']) }))
vi.mock('@/lib/orchestrator/client', () => ({ getOrchestratorClient: () => m.client }))
vi.mock('@/lib/db/settings', () => ({ getSetting: async () => null, setSetting: vi.fn() }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))

import { GET, PUT } from './route'

const NAMED = {
  maintenance_nodes: ['pve9'],
  excluded_clusters: ['c1', 'c2'],
  excluded_nodes: { c1: ['pve1'], c2: ['pve9'] },
  cluster_modes: { c1: 'manual', c2: 'automatic' },
}
const read = async () => (await callRoute(GET, { method: 'GET' })).json()

beforeEach(() => {
  vi.clearAllMocks()
  m.checkPermission.mockResolvedValue(null)
  m.providerAdmin.mockResolvedValue(null)
  m.wholeFleet.mockResolvedValue(true)
  m.client.get.mockResolvedValue({ data: { mode: 'manual', ...NAMED } })
  m.client.put.mockResolvedValue({ data: {} })
})

describe('GET', () => {
  it('is whole for the provider that runs the fleet', async () => {
    expect(await read()).toMatchObject(NAMED)
  })

  it('names only the clusters of a caller limited to some', async () => {
    m.wholeFleet.mockResolvedValue(false)
    expect(await read()).toMatchObject({
      mode: 'manual', maintenance_nodes: [], excluded_clusters: ['c1'], excluded_nodes: { c1: ['pve1'] }, cluster_modes: { c1: 'manual' },
    })
    expect(JSON.stringify(await read())).not.toMatch(/pve9|c2/)
  })
})

describe('PUT', () => {
  const put = async () => (await callRoute(PUT, { method: 'PUT', body: { mode: 'manual' } })).status

  it('needs the permission on the whole fleet', async () => {
    m.checkPermission.mockImplementation(async (_p: string, type?: string) => (type === 'global' ? new Response(null, { status: 403 }) : null))
    expect(await put()).toBe(403)
    expect(m.client.put).not.toHaveBeenCalled()
  })

  it('is refused outside the provider tenant, and saves otherwise', async () => {
    m.providerAdmin.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect(await put()).toBe(403)
    expect(await put()).toBe(200)
    expect(m.client.put).toHaveBeenCalledTimes(1)
  })
})
