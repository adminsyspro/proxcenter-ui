/**
 * Showback routes (roadmap#286): the report, the exports and the price grid.
 * The valuation and its gates are tested in lib/vdc/showback.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  read: vi.fn(),
  settingsGate: vi.fn(),
  visible: vi.fn(),
  load: vi.fn(),
  listVdcs: vi.fn(),
  loadSettings: vi.fn(),
  saveSettings: vi.fn(),
}))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_opts: unknown, handler: any) => handler }))
vi.mock('@/lib/vdc/showback/guard', () => ({ requireShowbackRead: m.read, requireShowbackSettings: m.settingsGate, visibleConnectionIds: m.visible }))
vi.mock('@/lib/vdc/showback/load', async importOriginal => ({ ...(await importOriginal<object>()), loadShowback: m.load }))
vi.mock('@/lib/vdc', () => ({ listVdcs: m.listVdcs }))
vi.mock('@/lib/vdc/showback/settings', async importOriginal => ({ ...(await importOriginal<object>()), loadShowbackSettings: m.loadSettings, saveShowbackSettings: m.saveSettings }))

import { GET as report } from './route'
import { GET as exportFile } from './export/route'
import { GET as getSettings, PUT as putSettings } from './settings/route'
import { parseShowbackSettings } from '@/lib/vdc/showback/settings'

const settings = { ...parseShowbackSettings({}), currency: 'CAD', providerName: 'STI' }
const charge = {
  periodStart: new Date('2026-11-02T00:00:00Z'), periodEnd: new Date('2026-11-03T00:00:00Z'),
  tenantId: 't-uni', tenantName: 'University', vdcId: 'vdc-a', vdcName: 'Physics', connectionId: 'conn-1', pvePoolName: 'p',
  sku: 'vcpu', storageId: null, quantity: 96, listUnitPrice: 0.01, contractedUnitPrice: 0.01, listCost: 0.96, cost: 0.96,
}
const filter = ['conn-1']
const get = (handler: any, qs: string) => handler(new Request(`http://x/api?${qs}`), { principal: { kind: 'token' } })

beforeEach(() => {
  vi.clearAllMocks()
  m.read.mockResolvedValue(null)
  m.settingsGate.mockResolvedValue(null)
  m.visible.mockResolvedValue(filter)
  m.load.mockResolvedValue({ valuation: { charges: [charge], unpriced: ['vm'] }, settings })
  m.loadSettings.mockResolvedValue(settings)
  m.saveSettings.mockImplementation(async (s: unknown) => s)
  m.listVdcs.mockResolvedValue([
    // Only the storages under a storage policy are measured apart: 'local' (primary) is not offered.
    { id: 'vdc-a', name: 'Physics', tenantName: 'University', storages: ['local'], storagePolicies: [{ storageId: 'nvme' }, { storageId: 'ceph' }] },
    { id: 'vdc-b', name: 'Ops', tenantName: undefined, storages: ['ceph'], storagePolicies: [{ storageId: 'ceph' }] },
    { id: 'vdc-c', name: 'Lab', tenantName: 'University', storages: ['local'] },
  ])
})

describe('GET /api/v1/admin/showback', () => {
  it('answers the month report of the visible connections', async () => {
    const res = await get(report, 'month=2026-11')
    const { data } = await res.json()

    expect(res.status).toBe(200)
    expect(data).toMatchObject({ period: '2026-11', currency: 'CAD', total: 0.96, unpriced: ['vm'] })
    expect(data.tenants[0].vdcs[0]).toMatchObject({ vdcName: 'Physics', cost: 0.96 })
    expect(m.load).toHaveBeenCalledWith(expect.objectContaining({ label: '2026-11' }), 'day', filter)
    expect(m.visible).toHaveBeenCalledWith({ kind: 'token' })
    expect(m.read).toHaveBeenCalledWith({ kind: 'token' })
  })

  it('stops at the gate and on a bad period', async () => {
    m.read.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await get(report, '')).status).toBe(403)
    expect(m.load).not.toHaveBeenCalled()
    expect((await get(report, 'month=11-2026')).status).toBe(400)
  })
})

describe('GET /api/v1/admin/showback/export', () => {
  it('sends FOCUS by default, named after the period', async () => {
    const res = await get(exportFile, 'date=2026-11-02')
    const text = await res.text()

    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="vdc-showback-focus-2026-11-02.csv"')
    expect(text.split('\n')[0]).toMatch(/^BilledCost,BillingAccountId,/)
    expect(text).toContain(',STI,')
    expect(m.load).toHaveBeenCalledWith(expect.objectContaining({ label: '2026-11-02' }), 'day', filter)
  })

  it('sends the simple CSV, hour by hour when asked', async () => {
    const res = await get(exportFile, 'date=2026-11-02&format=csv&granularity=hour')

    expect((await res.text()).split('\n')[0]).toBe('period_start,period_end,tenant,vdc,resource,storage,quantity,unit,unit_price,cost_CAD')
    expect(m.load).toHaveBeenCalledWith(expect.anything(), 'hour', filter)
  })

  it('refuses an unknown format, granularity or period, and stops at the gate', async () => {
    expect((await get(exportFile, 'format=xlsx')).status).toBe(400)
    expect((await get(exportFile, 'granularity=week')).status).toBe(400)
    expect((await get(exportFile, 'date=2026-11')).status).toBe(400)
    // A month by the hour is asked by the day.
    expect((await get(exportFile, 'month=2026-11&granularity=hour')).status).toBe(400)
    expect((await get(exportFile, 'granularity=hour')).status).toBe(400)
    m.read.mockResolvedValueOnce(new Response('no', { status: 404 }))
    expect((await get(exportFile, '')).status).toBe(404)
    expect(m.load).not.toHaveBeenCalled()
  })
})

describe('/api/v1/admin/showback/settings', () => {
  it('reads the grid with the vDCs and storages it can price', async () => {
    const { data } = await (await getSettings()).json()

    expect(data.settings.currency).toBe('CAD')
    expect(data.vdcs).toEqual([{ id: 'vdc-a', name: 'Physics', tenantName: 'University' }, { id: 'vdc-b', name: 'Ops', tenantName: '' }, { id: 'vdc-c', name: 'Lab', tenantName: 'University' }])
    expect(data.storages).toEqual(['ceph', 'nvme'])
  })

  it('saves a valid grid and refuses a bad one', async () => {
    const put = (body: string) => putSettings(new Request('http://x', { method: 'PUT', body }))
    const ok = await put(JSON.stringify({ ...settings, rates: { vcpuHour: 0.02, ramGibHour: null, storageGibMonth: 0.1, vmHour: null } }))

    expect(ok.status).toBe(200)
    expect(m.saveSettings.mock.calls[0][0].rates.vcpuHour).toBe(0.02)
    expect((await put('{')).status).toBe(400)
    expect((await put(JSON.stringify({ currency: 'euro' }))).status).toBe(400)
    // Well formed but not offered: a code no FinOps tool would know.
    expect((await put(JSON.stringify({ currency: 'XYZ' }))).status).toBe(400)
    expect((await put(JSON.stringify({ rates: { vcpuHour: -1 } }))).status).toBe(400)
  })

  it('stops both at the settings gate', async () => {
    m.settingsGate.mockResolvedValue(new Response('no', { status: 403 }))

    expect((await getSettings()).status).toBe(403)
    expect((await putSettings(new Request('http://x', { method: 'PUT', body: '{}' }))).status).toBe(403)
    expect(m.saveSettings).not.toHaveBeenCalled()
  })
})
