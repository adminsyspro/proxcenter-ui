import { describe, expect, it, vi, beforeEach } from 'vitest'

const getActiveAlertsMock = vi.fn()
const findManyMock = vi.fn()
const isAlertVisibleToTenantMock = vi.fn()
const { rbacScopeMock } = vi.hoisted(() => ({ rbacScopeMock: vi.fn() }))

import { FAKE_RBAC_SCOPE, forwardedRbacScope } from '@/__tests__/setup/rbacScope'

vi.mock('@/lib/orchestrator/client', () => ({
  alertsApi: { getActiveAlerts: (...args: unknown[]) => getActiveAlertsMock(...args) },
}))

vi.mock('@/lib/demo/demo-api', () => ({
  demoResponse: () => null,
}))

vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: vi.fn().mockResolvedValue('default'),
  getTenantConnectionIds: vi.fn().mockResolvedValue(new Set<string>()),
  getSessionPrisma: vi.fn().mockResolvedValue({
    alertSilence: {
      findMany: (...args: unknown[]) => findManyMock(...args),
    },
  }),
}))

const { infraMock } = vi.hoisted(() => ({ infraMock: vi.fn() }))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: (...a: unknown[]) => infraMock(...a),
  maskingScope: () => null,
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn().mockResolvedValue(null),
  getCurrentRbacInfraScope: (...args: unknown[]) => rbacScopeMock(...args),
  PERMISSIONS: { ALERTS_VIEW: 'alerts.view' },
}))

vi.mock('@/lib/alerts/visibility', () => ({
  isAlertVisibleToTenant: (...args: unknown[]) => isAlertVisibleToTenantMock(...args),
}))

vi.mock('@/lib/alerts/vdcVmids', () => ({
  getVdcVmidsByConnection: vi.fn().mockResolvedValue(undefined),
}))

import { GET } from '../route'
import { buildOrchestratorFingerprint } from '@/lib/alerts/orchestratorFingerprint'

function makeReq() {
  return new Request('http://localhost/api/v1/orchestrator/alerts/active')
}

beforeEach(() => {
  infraMock.mockReset().mockResolvedValue({ kind: 'provider' })
  getActiveAlertsMock.mockReset()
  findManyMock.mockReset()
  isAlertVisibleToTenantMock.mockReset()
  rbacScopeMock.mockReset().mockResolvedValue(null)
  isAlertVisibleToTenantMock.mockResolvedValue(true)
})

describe('GET /api/v1/orchestrator/alerts/active', () => {
  it('returns alerts unchanged when no silences exist', async () => {
    const alert = {
      connection_id: 'conn-1',
      type: 'memory',
      severity: 'warning',
      resource_type: 'node',
      resource: 'pve-node-1',
    }
    getActiveAlertsMock.mockResolvedValueOnce({ data: [alert] })
    findManyMock.mockResolvedValueOnce([])

    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toHaveLength(1)
    expect(body[0].resource).toBe('pve-node-1')
  })

  it('drops alerts whose fingerprint is silenced', async () => {
    const muted = {
      connection_id: 'conn-1',
      type: 'memory',
      severity: 'warning',
      resource_type: 'node',
      resource: 'pve-node-1',
    }
    const visible = {
      connection_id: 'conn-1',
      type: 'cpu',
      severity: 'warning',
      resource_type: 'node',
      resource: 'pve-node-2',
    }
    const mutedFp = buildOrchestratorFingerprint(muted)
    getActiveAlertsMock.mockResolvedValueOnce({ data: [muted, visible] })
    findManyMock.mockResolvedValueOnce([{ fingerprint: mutedFp }])

    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toHaveLength(1)
    expect(body[0].resource).toBe('pve-node-2')
  })

  it('queries silences with the non-expired OR clause', async () => {
    getActiveAlertsMock.mockResolvedValueOnce({ data: [{ connection_id: 'c', type: 'cpu' }] })
    findManyMock.mockResolvedValueOnce([])

    await GET(makeReq())

    expect(findManyMock).toHaveBeenCalledTimes(1)
    const where = findManyMock.mock.calls[0][0].where
    expect(where.OR).toBeDefined()
    expect(where.OR.some((c: { silencedUntil: unknown }) => c.silencedUntil === null)).toBe(true)
    expect(where.OR.some((c: { silencedUntil: { gt?: Date } }) => c.silencedUntil && (c.silencedUntil as { gt?: Date }).gt instanceof Date)).toBe(true)
  })

  it('skips the silence query when there are no alerts', async () => {
    getActiveAlertsMock.mockResolvedValueOnce({ data: [] })

    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual([])
    expect(findManyMock).not.toHaveBeenCalled()
  })

  it('tolerates a Prisma error (AlertSilence table missing) by returning visible alerts un-filtered', async () => {
    const alert = { connection_id: 'c', type: 'cpu', severity: 'warning', resource_type: 'node', resource: 'n' }
    getActiveAlertsMock.mockResolvedValueOnce({ data: [alert] })
    findManyMock.mockRejectedValueOnce(new Error('relation "AlertSilence" does not exist'))

    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toHaveLength(1)
  })

  it('filters out alerts not visible to the tenant before applying silence filter', async () => {
    const a1 = { connection_id: 'c', type: 'cpu', severity: 'warning', resource_type: 'node', resource: 'n1' }
    const a2 = { connection_id: 'c', type: 'cpu', severity: 'warning', resource_type: 'node', resource: 'n2' }
    getActiveAlertsMock.mockResolvedValueOnce({ data: [a1, a2] })
    // Only a2 is visible to this tenant
    isAlertVisibleToTenantMock.mockImplementation((a: { resource: string }) => Promise.resolve(a.resource === 'n2'))
    findManyMock.mockResolvedValueOnce([])

    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toHaveLength(1)
    expect(body[0].resource).toBe('n2')
  })
})

describe('RBAC infra scope forwarding (issue #525)', () => {
  const alert = { connection_id: 'conn-1', type: 'cpu', resource: 'node-1' }

  beforeEach(() => {
    getActiveAlertsMock.mockResolvedValue({ data: [alert] })
    findManyMock.mockResolvedValue([])
  })

  it('forwards null for an unrestricted caller and keeps the alert', async () => {
    const activeRes = await GET(makeReq())
    expect(activeRes.status).toBe(200)
    expect(await activeRes.json()).toHaveLength(1)
    expect(forwardedRbacScope(isAlertVisibleToTenantMock)).toBeNull()
  })

  it('forwards the caller scope into the visibility ctx', async () => {
    rbacScopeMock.mockResolvedValue(FAKE_RBAC_SCOPE)
    const activeRes = await GET(makeReq())
    expect(activeRes.status).toBe(200)
    expect(forwardedRbacScope(isAlertVisibleToTenantMock)).toBe(FAKE_RBAC_SCOPE)
    expect(rbacScopeMock).toHaveBeenCalledWith('alerts.view')
  })
})

describe('GET /api/v1/orchestrator/alerts/active: a vDC tenant reads no host name in the message of an alert', () => {
  const alert = { connection_id: 'conn-1', type: 'cpu', resource_type: 'vm', resource: '100', message: 'VM web-01 on pve1: CPU at 97%' }

  it('the alert itself is unchanged', async () => {
    infraMock.mockResolvedValue({ kind: 'iaas', vdcScope: { nodesByConnection: new Map([['conn-1', new Set(['pve1'])]]) } })
    getActiveAlertsMock.mockResolvedValueOnce({ data: [alert] })
    findManyMock.mockResolvedValueOnce([])

    expect(await (await GET(makeReq())).json()).toEqual([{ ...alert, message: 'VM web-01 on (host): CPU at 97%' }])
  })

  it('the provider reads the message whole', async () => {
    getActiveAlertsMock.mockResolvedValueOnce({ data: [alert] })
    findManyMock.mockResolvedValueOnce([])

    expect(await (await GET(makeReq())).json()).toEqual([alert])
  })
})
