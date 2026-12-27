// The report routes forward the fields they know, with the caller's scope
// imposed on them; the scope modules are real, the tenant and PVE are not.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ fetch: vi.fn(), infra: vi.fn(), tenant: vi.fn(), superAdmin: vi.fn(), pveFetch: vi.fn() }))

vi.mock('next-auth', () => ({ getServerSession: async () => ({ user: { id: 'u1' } }) }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: async () => null,
  getCurrentRbacInfraScope: async () => null,
  isUserSuperAdmin: () => m.superAdmin(),
  PERMISSIONS: { REPORTS_VIEW: 'reports.view', REPORTS_MANAGE: 'reports.manage' },
}))
vi.mock('@/lib/tenant', () => ({
  DEFAULT_TENANT_ID: 'default',
  getCurrentTenantId: () => m.tenant(),
  getSessionPrisma: async () => ({ connection: { findMany: async () => [{ id: 'own' }] } }),
}))
vi.mock('@/lib/tenant/infraScope', async orig => ({
  ...(await orig<typeof import('@/lib/tenant/infraScope')>()),
  getTenantInfrastructureScope: () => m.infra(),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findMany: async () => [{ id: 'own' }, { id: 'other' }] } } }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => m.pveFetch(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/orchestrator', async orig => ({ ...(await orig<typeof import('@/lib/orchestrator')>()), orchestratorFetch: (...a: unknown[]) => m.fetch(...a) }))

import { POST as generate } from './route'
import { POST as createSchedule } from './schedules/route'
import { PUT as updateSchedule } from './schedules/[id]/route'
import { POST as runSchedule } from './schedules/[id]/run/route'

const vdcScope = {
  connectionIds: new Set(['shared']),
  pbsConnectionIds: new Set<string>(),
  nodesByConnection: new Map([['shared', new Set(['n1'])]]),
  storagesByConnection: new Map([['shared', new Set(['st1'])]]),
  poolsByConnection: new Map([['shared', new Set(['pool-a'])]]),
}
const asIaas = () => { m.tenant.mockResolvedValue('acme'); m.infra.mockResolvedValue({ kind: 'iaas', vdcScope }) }
const asMsp = () => { m.tenant.mockResolvedValue('msp'); m.infra.mockResolvedValue({ kind: 'msp', connectionIds: new Set(['own']) }) }

const call = (handler: unknown, body?: unknown) => callRoute(handler as any, { method: 'POST', body, params: { id: 's1' } } as any)
const sent = () => m.fetch.mock.calls.find(c => ['POST', 'PUT'].includes(c[1]?.method))?.[1].body

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  m.tenant.mockResolvedValue('default')
  m.infra.mockResolvedValue({ kind: 'provider' })
  m.superAdmin.mockResolvedValue(false)
  m.fetch.mockResolvedValue({ id: 's1', type: 'inventory' })
  m.pveFetch.mockResolvedValue([{ vmid: 100, pool: 'pool-a' }, { vmid: 200, pool: 'pool-b' }])
})

const WRITES = [['generate', generate], ['create a schedule', createSchedule], ['update a schedule', updateSchedule]] as const

describe.each(WRITES)('%s', (_label, handler) => {
  it.each([
    { Connection_IDs: null }, { Node_Filter: {} }, { VMID_Filter: null }, { STORAGE_FILTER: null }, { TYPE: 'vdc' }, { ['connection_id\u017F']: [] },
  ])('forwards no other spelling of a field: %o', async extra => {
    asIaas()
    const res = await call(handler, { type: 'inventory', connection_ids: [], ...extra })
    expect(res.status === 400 || !Object.keys(sent()).some(k => k in extra)).toBe(true)
    if (!('Node_Filter' in extra || 'VMID_Filter' in extra || 'STORAGE_FILTER' in extra)) expect(res.status).toBe(400)
  })

  it('imposes the scope of a vDC tenant over the one asked for', async () => {
    asIaas()
    const res = await call(handler, { name: 'n', type: 'inventory', connection_ids: ['other'], node_filter: {}, vmid_filter: {}, storage_filter: {}, tenant_id: 'x' })
    expect(res.status).toBeLessThan(300)
    expect(sent()).toEqual({
      name: 'n', type: 'inventory', connection_ids: ['shared'],
      node_filter: { shared: ['n1'] }, vmid_filter: { shared: [100] }, storage_filter: { shared: ['st1'] },
    })
  })

  it('leaves the shared nodes out of the alerts report of a vDC tenant', async () => {
    asIaas()
    await call(handler, { type: 'alerts' })
    expect(sent().node_filter).toEqual({})
    expect(sent().vmid_filter).toEqual({ shared: [100] })
  })

  it('keeps no guest of a cluster whose pools cannot be read', async () => {
    asIaas()
    m.pveFetch.mockRejectedValue(new Error('down'))
    await call(handler, { type: 'alerts' })
    expect(sent().vmid_filter).toEqual({ shared: [-1] })
  })

  it('keeps an MSP tenant on the clusters it owns, without the caller filters', async () => {
    asMsp()
    await call(handler, { type: 'capacity', connection_ids: ['own', 'other'], node_filter: { own: ['x'] } })
    expect(sent()).toEqual({ type: 'capacity', connection_ids: ['own'] })
  })

  it('gives the vdc report to a super admin only', async () => {
    expect((await call(handler, { type: 'vdc' })).status).toBe(403)
    expect(sent()).toBeUndefined()
    m.superAdmin.mockResolvedValue(true)
    expect((await call(handler, { type: 'vdc', connection_ids: ['own'] })).status).toBeLessThan(300)
    expect(sent()).toEqual({ type: 'vdc' })
  })

  it.each([[['vdc']], [{ type: 'vdc' }], [1], [true]])('refuses a type that is not a string: %o', async type => {
    expect((await call(handler, { type })).status).toBe(400)
    expect(sent()).toBeUndefined()
  })

  it('keeps the fields of the dialog for the provider', async () => {
    const body = handler === generate
      ? { type: 'compliance', name: 'n', date_from: '2026-01-01', date_to: '2026-01-02', connection_ids: ['other'], sections: ['summary'], language: 'fr', framework_id: 'cis' }
      : { type: 'backup', name: 'n', enabled: false, frequency: 'weekly', day_of_week: 1, day_of_month: 2, time_of_day: '08:00', connection_ids: ['other'], sections: ['summary'], recipients: ['a@b'], language: 'fr' }
    await call(handler, body)
    expect(sent()).toEqual(body)
  })
})

describe('a stored schedule', () => {
  it('is judged on its own type when the update names none', async () => {
    m.fetch.mockResolvedValue({ id: 's1', type: 'vdc' })
    expect((await call(updateSchedule, { recipients: ['a@b'] })).status).toBe(403)
    expect((await call(updateSchedule, { type: null, recipients: ['a@b'] })).status).toBe(403)
    expect(sent()).toBeUndefined()
  })

  it('of alerts keeps the shared nodes out when a vDC tenant edits another field', async () => {
    asIaas()
    m.fetch.mockResolvedValue({ id: 's1', type: 'alerts' })
    await call(updateSchedule, { enabled: false })
    expect(sent()).toMatchObject({ enabled: false, connection_ids: ['shared'] })
    expect(sent().node_filter).toEqual({})
  })

  it('of the vdc report runs for a super admin only', async () => {
    m.fetch.mockResolvedValue({ id: 's1', type: 'vdc' })
    expect((await call(runSchedule)).status).toBe(403)
    expect(m.fetch.mock.calls.some(c => c[1]?.method === 'POST')).toBe(false)
    m.superAdmin.mockResolvedValue(true)
    expect((await call(runSchedule)).status).toBe(202)
    expect(m.fetch).toHaveBeenLastCalledWith('/reports/schedules/s1/run', { method: 'POST' })
  })
})
