// PUT /alerts/rules/[id]: the rule stays on a connection of the caller's tenant, as at its creation.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ fetch: vi.fn(), tenant: vi.fn(), connections: vi.fn(), infra: vi.fn(), vdc: vi.fn() }))

vi.mock('@/lib/tenant', () => ({
  DEFAULT_TENANT_ID: 'default',
  getCurrentTenantId: () => m.tenant(),
  getTenantConnectionIds: () => m.connections(),
  getSessionPrisma: async () => ({ connection: { findMany: async () => [{ id: 'own' }] } }),
}))
vi.mock('@/lib/tenant/infraScope', async orig => ({
  ...(await orig<typeof import('@/lib/tenant/infraScope')>()),
  getTenantInfrastructureScope: () => m.infra(),
}))
vi.mock('@/lib/vdc/scope', () => ({ getVdcScope: () => m.vdc() }))
vi.mock('@/lib/orchestrator/client', async orig => ({ ...(await orig<typeof import('@/lib/orchestrator/client')>()), orchestratorFetch: (...a: unknown[]) => m.fetch(...a) }))
vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, getCurrentRbacInfraScope: async () => null, PERMISSIONS: { CONNECTION_VIEW: 'connection.view', ALERTS_MANAGE: 'alerts.manage' } }))
vi.mock('@/lib/demo/demo-api', () => ({ demoResponse: () => null }))
vi.mock('@/lib/alerts/ruleOwners', () => ({ ruleVisibleToTenant: async () => true, deleteRuleOwner: vi.fn(), setRuleOwner: vi.fn() }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))

import { POST } from '../route'
import { PUT } from './route'

let stored: Record<string, unknown>
const put = (body: any) => callRoute(PUT as any, { method: 'PUT', body, params: { id: 'r1' } } as any)
const post = (body: any) => callRoute(POST as any, { method: 'POST', body })
const sent = () => m.fetch.mock.calls.find(c => c[1]?.method)?.[1].body

beforeEach(() => {
  vi.clearAllMocks()
  stored = { id: 'r1', connection_id: 'own' }
  m.fetch.mockImplementation(async (_p: string, o?: unknown) => (o ? { id: 'r1' } : stored))
  m.tenant.mockResolvedValue('acme')
  m.connections.mockResolvedValue(new Set(['own', 'own-2']))
  m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { connectionIds: new Set(['own']) } })
  m.vdc.mockResolvedValue({ nodesByConnection: new Map([['own', new Set(['n1'])]]) })
})

describe('PUT /alerts/rules/[id]', () => {
  it('refuses a connection the tenant does not reach', async () => {
    expect((await put({ name: 'r', connection_id: 'foreign' })).status).toBe(403)
    expect(sent()).toBeUndefined()
  })

  it.each([{ Connection_ID: '' }, { Node_Pattern: '' }])('refuses another spelling of a field %o, on creation too', async extra => {
    expect((await put({ name: 'r', connection_id: 'own', ...extra })).status).toBe(400)
    expect((await post({ name: 'r', connection_id: 'own', ...extra })).status).toBe(400)
    expect(sent()).toBeUndefined()
  })

  it('updates a rule on a connection of the tenant, pinned to its nodes', async () => {
    expect((await put({ id: 'r9', created_at: 'x', name: 'r', connection_id: 'own', node_pattern: '.*' })).status).toBe(200)
    expect(sent()).toEqual({ name: 'r', connection_id: 'own', node_pattern: '^(n1)$' })
  })

  it('keeps the stored connection of a body that names none', async () => {
    expect((await put({ name: 'r' })).status).toBe(200)
    expect(sent().connection_id).toBe('own')
  })

  it('gives a tenant rule without any connection the one of the tenant', async () => {
    stored = { id: 'r1' }
    expect((await put({ name: 'r', connection_id: '' })).status).toBe(200)
    expect(sent().connection_id).toBe('own')
  })

  it('refuses a tenant rule stored on a connection the tenant lost', async () => {
    stored = { id: 'r1', connection_id: 'lost' }
    expect((await put({ name: 'r' })).status).toBe(403)
  })

  it('lets the provider edit a fleet-wide rule, one of a deleted connection, and no unknown connection', async () => {
    m.tenant.mockResolvedValue('default')
    stored = { id: 'r1' }
    expect((await put({ name: 'r', connection_id: '', node_pattern: '^a' })).status).toBe(200)
    expect(sent()).toEqual({ name: 'r', connection_id: '', node_pattern: '^a' })
    stored = { id: 'r1', connection_id: 'deleted' }
    expect((await put({ name: 'r', connection_id: 'deleted' })).status).toBe(200)
    expect((await put({ name: 'r', connection_id: 'unknown' })).status).toBe(403)
  })
})
