// A permission held on one cluster only (here c1) does not reach the objects of
// another one (c2), nor those that concern every cluster. The routes check the
// permission first without a cluster, so each has to judge the object itself.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  fetch: vi.fn(),
  rbacScope: vi.fn(),
  infra: vi.fn(),
  tenant: vi.fn(),
  alertRule: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
}))

vi.mock('@/lib/rbac', async orig => ({
  PERMISSIONS: (await orig<typeof import('@/lib/rbac')>()).PERMISSIONS,
  checkPermission: async () => null,
  getCurrentRbacInfraScope: (p: string) => m.rbacScope(p),
}))
vi.mock('@/lib/tenant', () => ({
  DEFAULT_TENANT_ID: 'default',
  getCurrentTenantId: () => m.tenant(),
  getTenantConnectionIds: async () => new Set(['c1', 'c2']),
  getSessionPrisma: async () => ({}),
}))
vi.mock('@/lib/tenant/infraScope', async orig => ({
  ...(await orig<typeof import('@/lib/tenant/infraScope')>()),
  getTenantInfrastructureScope: () => m.infra(),
}))
vi.mock('@/lib/db/prisma', () => ({
  prisma: { alertRule: m.alertRule, alertInstance: { updateMany: vi.fn(), deleteMany: vi.fn() }, connection: { findMany: async () => [{ id: 'c1' }, { id: 'c2' }] } },
}))
vi.mock('@/lib/orchestrator/headers', () => ({ orchestratorHeaders: async (extra: object = {}) => extra }))
vi.mock('@/lib/orchestrator/client', async orig => ({ ...(await orig<typeof import('@/lib/orchestrator/client')>()), orchestratorFetch: (...a: unknown[]) => m.fetch(...a) }))
vi.mock('@/lib/orchestrator', async orig => ({ ...(await orig<typeof import('@/lib/orchestrator')>()), orchestratorFetch: (...a: unknown[]) => m.fetch(...a) }))
vi.mock('@/lib/demo/demo-api', () => ({ demoResponse: () => null }))
vi.mock('@/lib/alerts/ruleOwners', () => ({ ruleVisibleToTenant: async () => true, deleteRuleOwner: vi.fn(), setRuleOwner: vi.fn() }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))

import * as localRules from '../alert-rules/route'
import * as localRule from '../alert-rules/[id]/route'
import * as eventRules from './alerts/rules/route'
import * as eventRule from './alerts/rules/[id]/route'
import * as eventRuleToggle from './alerts/rules/[id]/toggle/route'
import * as reports from './reports/route'
import * as report from './reports/[id]/route'
import * as schedules from './reports/schedules/route'
import * as schedule from './reports/schedules/[id]/route'
import * as scheduleRun from './reports/schedules/[id]/run/route'
import * as updates from './rolling-updates/route'
import * as update from './rolling-updates/[id]/route'
import * as updateAction from './rolling-updates/[id]/[action]/route'

/** One object per cluster, `all` concerning every one: its id tells which. */
const IDS = ['c1', 'c2', 'all'] as const
const connection = (id: string) => (id === 'all' ? '' : id)
const eventRow = (id: string) => ({ id, name: id, connection_id: connection(id) })
const reportRow = (id: string) => ({ id, type: 'backup', connection_ids: id === 'all' ? [] : [id] })
const updateRow = (id: string) => ({ id, connection_id: connection(id), status: 'running' })
const localRow = (id: string) => ({
  id, tenantId: 'default', name: id, metric: 'cpu', operator: 'gt', threshold: 90, severity: 'warning', enabled: true,
  scopeType: id === 'all' ? 'all' : 'connection', scopeTarget: id === 'all' ? null : id, createdAt: new Date(0), updatedAt: new Date(0),
})
const LOCAL_BODY = { name: 'r', metric: 'cpu', operator: 'gt', threshold: 90, severity: 'warning', enabled: false }

const writes = () => m.fetch.mock.calls.filter(c => (c[1] as { method?: string } | undefined)?.method).length
const httpFetch = vi.fn()
vi.stubGlobal('fetch', httpFetch)

beforeEach(() => {
  vi.clearAllMocks()
  m.infra.mockResolvedValue({ kind: 'provider' })
  m.tenant.mockResolvedValue('default')
  m.rbacScope.mockResolvedValue({ fullConnections: new Set(['c1']), nodesByConnection: new Map(), guestDerived: false })
  m.fetch.mockImplementation(async (path: string, o?: { method?: string }) => {
    if (o?.method) return { ok: true, id: 'x' }
    const last = path.split('?')[0].split('/').pop()!
    const row: (id: string) => object = path.startsWith('/alerts') ? eventRow : reportRow
    if ((IDS as readonly string[]).includes(last)) return row(last)
    return path.startsWith('/reports?') ? { data: IDS.map(id => row(id)), total: 3 } : IDS.map(id => row(id))
  })
  httpFetch.mockImplementation(async (url: string, o?: { method?: string }) => {
    const id = url.split('/rolling-updates/')[1]?.split('/')[0]
    return Response.json({ data: o?.method ? { ok: true } : id ? updateRow(id) : IDS.map(updateRow) })
  })
  m.alertRule.findMany.mockResolvedValue(IDS.map(localRow))
  m.alertRule.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => localRow(where.id))
  m.alertRule.updateMany.mockResolvedValue({ count: 1 })
  m.alertRule.deleteMany.mockResolvedValue({ count: 1 })
})

type Handler = Parameters<typeof callRoute>[0]
const statuses = async (handler: unknown, opts: Parameters<typeof callRoute>[1] = {}, ids: readonly string[] = IDS) => {
  const out: number[] = []
  for (const id of ids) out.push((await callRoute(handler as Handler, { method: 'GET', ...opts, params: { id, ...opts.params } })).status)
  return out
}
const listed = async (handler: unknown) => {
  const body = await (await callRoute(handler as Handler, { method: 'GET' })).json()
  return (Array.isArray(body) ? body : body.data).map((r: { id: string }) => r.id)
}

describe('lists', () => {
  it('show the objects of the granted cluster', async () => {
    expect(await listed(updates.GET)).toEqual(['c1'])
    expect(await listed(reports.GET)).toEqual(['c1'])
    expect(await listed(schedules.GET)).toEqual(['c1'])
  })

  it('keep the alert rules that watch every cluster readable', async () => {
    expect(await listed(eventRules.GET)).toEqual(['c1', 'all'])
    expect(await listed(localRules.GET)).toEqual(['c1', 'all'])
  })

  it('are whole for a caller nothing narrows', async () => {
    m.rbacScope.mockResolvedValue(null)
    for (const list of [updates.GET, reports.GET, schedules.GET, eventRules.GET, localRules.GET]) expect(await listed(list)).toEqual([...IDS])
  })
})

describe('one object', () => {
  it.each([
    ['rolling update', update.GET], ['report', report.GET], ['report schedule', schedule.GET],
  ])('%s: read on the granted cluster only', async (_n, handler) => {
    expect(await statuses(handler)).toEqual([200, 404, 404])
  })

  it.each([['event rule', eventRule.GET], ['alert rule', localRule.GET]])('%s: one that watches every cluster is read too', async (_n, handler) => {
    expect(await statuses(handler)).toEqual([200, 404, 200])
  })

  it.each([
    ['report delete', report.DELETE, { method: 'DELETE' }],
    ['schedule delete', schedule.DELETE, { method: 'DELETE' }],
    ['schedule update', schedule.PUT, { method: 'PUT', body: { name: 's', type: 'backup', connection_ids: ['c1'] } }],
    ['schedule run', scheduleRun.POST, { method: 'POST', body: {} }],
    ['event rule delete', eventRule.DELETE, { method: 'DELETE' }],
    ['event rule update', eventRule.PUT, { method: 'PUT', body: { name: 'r', connection_id: 'c1' } }],
    ['event rule toggle', eventRuleToggle.POST, { method: 'POST', body: {} }],
  ] as const)('%s: refused elsewhere, nothing sent', async (_n, handler, opts) => {
    expect(await statuses(handler, opts as never, ['c2', 'all'])).toEqual([404, 404])
    expect(writes()).toBe(0)
    expect((await statuses(handler, opts as never, ['c1']))[0]).toBeLessThan(300)
    expect(writes()).toBe(1)
  })

  it('rolling update action: refused elsewhere, nothing sent', async () => {
    const sent = () => httpFetch.mock.calls.filter(c => c[1]?.method).length
    const pause = { method: 'POST' as const, params: { action: 'pause' } }
    expect(await statuses(updateAction.POST, pause, ['c2', 'all'])).toEqual([404, 404])
    expect(sent()).toBe(0)
    expect(await statuses(updateAction.POST, pause, ['c1'])).toEqual([200])
    expect(sent()).toBe(1)
  })

  it('rolling update action: not sent when the update cannot be read', async () => {
    httpFetch.mockResolvedValue(new Response('<html>', { status: 502 }))
    expect(await statuses(updateAction.POST, { method: 'POST', params: { action: 'pause' } }, ['c1'])).toEqual([502])
    expect(httpFetch).toHaveBeenCalledTimes(1)
  })
})

describe('event rules', () => {
  const post = async (body: Record<string, string>) => (await callRoute(eventRules.POST as Handler, { method: 'POST', body: { name: 'r', ...body } })).status

  it('are created on the granted cluster, not on another nor on every one', async () => {
    expect([await post({ connection_id: 'c2' }), await post({})]).toEqual([403, 403])
    expect(writes()).toBe(0)
    expect(await post({ connection_id: 'c1' })).toBeLessThan(300)
  })

  it('do not leave the granted cluster', async () => {
    expect(await statuses(eventRule.PUT, { method: 'PUT', body: { name: 'r', connection_id: 'c2' } }, ['c1'])).toEqual([403])
  })

  it('are read by a vDC tenant without the node names pinned for it', async () => {
    m.rbacScope.mockResolvedValue(null)
    m.tenant.mockResolvedValue('t1')
    m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { connectionIds: new Set(['c1']) } })
    m.fetch.mockResolvedValue({ id: 'c1', connection_id: 'c1', node_pattern: '^(pve1)$' })
    for (const [handler, method] of [[eventRule.GET, 'GET'], [eventRuleToggle.POST, 'POST']] as const) {
      const body = await (await callRoute(handler as Handler, { method, params: { id: 'c1' } })).json()
      expect(body).toEqual({ id: 'c1', connection_id: 'c1' })
    }
  })
})

describe('alert rules', () => {
  const target = (scopeType: string, scopeTarget?: string) => ({ ...LOCAL_BODY, scopeType, ...(scopeTarget ? { scopeTarget } : {}) })

  it('are created on the granted cluster or one of its nodes, not elsewhere', async () => {
    const post = async (body: Record<string, unknown>) => (await callRoute(localRules.POST as Handler, { method: 'POST', body: body as never })).status
    expect([await post(target('connection', 'c2')), await post(target('node', 'c2:n1')), await post(target('all')), await post(LOCAL_BODY)]).toEqual([403, 403, 403, 403])
    expect(m.alertRule.create).not.toHaveBeenCalled()
    expect([await post(target('connection', 'c1')), await post(target('node', 'c1:n1'))]).toEqual([201, 201])
  })

  it('are changed and deleted on the granted cluster only, and stay there', async () => {
    const put = (body: object) => ({ method: 'PUT' as const, body: body as never })
    expect(await statuses(localRule.PUT, put(target('connection', 'c1')))).toEqual([200, 404, 404])
    expect(await statuses(localRule.PUT, put(target('connection', 'c2')), ['c1'])).toEqual([403])
    expect(m.alertRule.update).toHaveBeenCalledTimes(1)
    expect(await statuses(localRule.PATCH, { method: 'PATCH', body: { enabled: false } })).toEqual([200, 404, 404])
    expect(await statuses(localRule.DELETE, { method: 'DELETE' })).toEqual([200, 404, 404])
    expect([m.alertRule.updateMany.mock.calls.length, m.alertRule.deleteMany.mock.calls.length]).toEqual([1, 1])
  })
})
