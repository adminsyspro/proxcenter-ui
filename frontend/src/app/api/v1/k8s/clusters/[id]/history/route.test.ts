import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const historyMock = vi.fn()
const findManyMock = vi.fn()
const checkPermissionMock = vi.fn()
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: (...a: any[]) => gateMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ readHistory: (...a: any[]) => historyMock(...a) }))
const storedMock = vi.fn()
const settingsMock = vi.fn()
vi.mock('@/lib/k8s/storedEvents', () => ({ fetchStoredEvents: (...a: any[]) => storedMock(...a), getEventSettings: (...a: any[]) => settingsMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { auditLog: { findMany: (...a: any[]) => findManyMock(...a) } } }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_AUDIT: 'admin.audit' }, checkPermission: (...a: any[]) => checkPermissionMock(...a) }))

const params = { id: 'c1' }
const auditRow = { timestamp: new Date('2026-11-27T10:00:00Z'), action: 'scale', status: 'success', resourceType: 'kubernetesWorkload', resourceId: 'c1/shop/deployment/web', resourceName: 'web', userEmail: 'ops@lab', details: { replicas: 2 } }
const event = { source: 'event', at: '2026-11-27T09:00:00Z', kind: 'pod', namespace: 'shop', name: 'web-1', type: 'Normal', reason: 'Pulled', message: 'ok', count: 1 }

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', cluster: { credentialVersion: 3 }, credential: {} })
  historyMock.mockReset().mockResolvedValue({ ok: true, value: { entries: [event], partial: false } })
  findManyMock.mockReset().mockResolvedValue([auditRow])
  checkPermissionMock.mockReset().mockResolvedValue(null)
  storedMock.mockReset().mockResolvedValue({ ok: true, entries: [], truncated: false })
  settingsMock.mockReset().mockResolvedValue({ ok: true, value: { retentionDays: 14 } })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-27T12:00:00Z'))
})

const get = async (searchParams: Record<string, string> = {}) => callRoute((await import('./route')).GET, { params, searchParams })

describe('GET history', () => {
  it('returns the gate response without reading anything', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    expect((await get()).status).toBe(403)
    expect(historyMock).not.toHaveBeenCalled()
    expect(findManyMock).not.toHaveBeenCalled()
  })
  it('merges cluster history and the actions of this cluster, newest first', async () => {
    const body: any = await readJson(await get())
    expect(body.entries.map((e: any) => [e.source, e.name, e.user])).toEqual([['action', 'web', 'ops@lab'], ['event', 'web-1', undefined]])
    const where = findManyMock.mock.calls[0][0].where
    expect(where).toMatchObject({ tenantId: 't1', category: 'k8s', OR: [{ resourceId: 'c1' }, { resourceId: { startsWith: 'c1/' } }] })
    expect(where.action.in).not.toContain('logs')
  })
  it('hides who acted from a caller who cannot read the audit log', async () => {
    checkPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const body: any = await readJson(await get())
    expect(body.entries[0].user).toBeUndefined()
  })
  it('passes a namespace through and refuses an invalid one', async () => {
    await get({ namespace: 'shop' })
    expect(historyMock).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'shop', credentialVersion: 3 }))
    expect((await get({ namespace: 'Bad!' })).status).toBe(400)
  })
  it('maps a refused cluster read to 403 and an unreachable one to 502 when nothing is stored either', async () => {
    storedMock.mockResolvedValue({ ok: false, entries: [], truncated: false })
    historyMock.mockResolvedValue({ ok: false, error: 'forbidden' })
    expect((await get()).status).toBe(403)
    historyMock.mockResolvedValue({ ok: false, error: 'unreachable' })
    expect((await get()).status).toBe(502)
  })

  it('serves the stored events and the actions of a cluster that does not answer', async () => {
    historyMock.mockResolvedValue({ ok: false, error: 'unreachable' })
    storedMock.mockResolvedValue({ ok: true, entries: [{ ...event, uid: 'e1' }], truncated: false })
    const res = await get()
    expect(res.status).toBe(200)
    const body: any = await readJson(res)
    expect(body.liveUnavailable).toBe(true)
    expect(body.entries.map((e: any) => e.source)).toEqual(['action', 'event'])
  })

  it('gives the retention and says when the period was cut', async () => {
    storedMock.mockResolvedValue({ ok: true, entries: [], truncated: true })
    const body: any = await readJson(await get())
    expect(body.retentionDays).toBe(14)
    expect(body.truncated).toBe(true)
    settingsMock.mockResolvedValue({ ok: false })
    expect((await readJson(await get()) as any).retentionDays).toBeNull()
  })

  it('reads the stored events of the period with the live ones, one copy each, and drops older entries', async () => {
    storedMock.mockResolvedValue({ ok: true, entries: [{ ...event, uid: 'e9', name: 'old-pod', at: '2026-11-27T02:00:00Z' }, { ...event, uid: 'e1', at: '2026-11-27T09:00:00Z' }] })
    historyMock.mockResolvedValue({ ok: true, value: { entries: [{ ...event, uid: 'e1' }, { ...event, uid: 'e0', name: 'ancient', at: '2026-11-20T00:00:00Z' }], partial: false } })
    const body: any = await readJson(await get({ period: '24h' }))
    expect(storedMock).toHaveBeenCalledWith('c1', '2026-11-26T12:00:00.000Z', '2026-11-27T12:00:00.000Z', undefined)
    expect(body.entries.filter((e: any) => e.source === 'event').map((e: any) => e.name)).toEqual(['web-1', 'old-pod'])
    expect(body.storedUnavailable).toBe(false)
    expect(findManyMock.mock.calls[0][0].where.timestamp).toEqual({ gte: new Date('2026-11-26T12:00:00.000Z') })
  })

  it('serves the live history when the store cannot be read, and refuses an unknown period', async () => {
    storedMock.mockResolvedValue({ ok: false, entries: [] })
    const body: any = await readJson(await get())
    expect(body.storedUnavailable).toBe(true)
    expect(body.entries.length).toBeGreaterThan(0)
    expect((await get({ period: '1y' })).status).toBe(400)
  })
})

