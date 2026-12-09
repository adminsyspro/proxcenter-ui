import { describe, it, expect, vi, beforeEach } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const { checkPermissionMock, getAuditLogsMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  getAuditLogsMock: vi.fn(),
}))

vi.mock('@/lib/audit', () => ({ getAuditLogs: getAuditLogsMock }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  PERMISSIONS: { ADMIN_AUDIT: 'admin.audit' },
}))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'default' }))
// What tenantHostNames answers: null (provider) unless a test says otherwise.
const { hostNamesMock } = vi.hoisted(() => ({ hostNamesMock: vi.fn<() => Promise<string[] | null>>(async () => null) }))
vi.mock('@/lib/vdc/hostNames', async io => ({
  ...await io<typeof import('@/lib/vdc/hostNames')>(),
  tenantHostNames: () => hostNamesMock(),
}))

import { GET } from './route'

beforeEach(() => {
  vi.clearAllMocks()
  hostNamesMock.mockResolvedValue(null)
  checkPermissionMock.mockResolvedValue(null)
  getAuditLogsMock.mockResolvedValue({ data: [], total: 0 })
})

describe('GET /api/v1/audit', () => {
  it('passes the tenant and the filters to getAuditLogs, dropping empty ones', async () => {
    const res = await callRoute(GET, { searchParams: { category: 'auth', limit: '10' } })
    expect(res.status).toBe(200)
    expect(getAuditLogsMock).toHaveBeenCalledWith({ tenantId: 'default', limit: 10, offset: 0, category: 'auth', action: null, status: null })
  })

  it('keeps the page sizes the audit page asks for', async () => {
    for (const size of [25, 50, 100]) {
      await callRoute(GET, { searchParams: { limit: String(size), offset: String(size * 3) } })
      expect(getAuditLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({ limit: size, offset: size * 3 }))
    }
  })

  it('clamps an oversized limit to 500 rows', async () => {
    await callRoute(GET, { searchParams: { limit: '1000000' } })
    expect(getAuditLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 500 }))
  })

  it('falls back to 100 rows and offset 0 on absent, zero, negative or unparseable paging', async () => {
    await callRoute(GET)
    expect(getAuditLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100, offset: 0 }))

    for (const bad of ['0', '-5', 'abc', 'Infinity']) {
      await callRoute(GET, { searchParams: { limit: bad, offset: bad } })
      expect(getAuditLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100, offset: 0 }))
    }
  })

  it('answers "Server error" when the read throws without a message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getAuditLogsMock.mockRejectedValue({})
    const res = await callRoute(GET)
    expect(res.status).toBe(500)
    expect((await readJson<any>(res)).error).toBe('Server error')
    expect(errorSpy).toHaveBeenCalledWith('GET audit error:', {})
  })
})

describe('GET /api/v1/audit: a vDC tenant reads no host name in its journal', () => {
  const row = {
    id: 'a1',
    action: 'start',
    resource_id: '100',
    resource_name: 'web-01',
    details: JSON.stringify({ route: '/api/v1/connections/c1/guests/qemu/pve1/100/start', params: { id: 'c1', node: 'pve1', vmid: '100' }, node: 'pve1' }),
    error_message: "PVE 500 /nodes/pve1/qemu/100/status/start: storage 'tank' is not available on node 'pve1'",
  }
  const taskRow = { id: 'a2', action: 'stop', resource_id: 'UPID:pve2:1:2:3:qmstop:100:root@pam:', resource_name: null, details: null, error_message: null }

  beforeEach(() => getAuditLogsMock.mockResolvedValue({ data: [row, taskRow], meta: { total: 2, limit: 100, offset: 0 } }))

  it('in the details, the error or the resource of a row; the rest of the row stays', async () => {
    hostNamesMock.mockResolvedValue(['pve1', 'pve2'])

    const body = await readJson<any>(await callRoute(GET))

    expect(body.meta.total).toBe(2)
    expect(JSON.parse(body.data[0].details)).toEqual({
      route: '/api/v1/connections/c1/guests/qemu/(host)/100/start',
      params: { id: 'c1', node: '(host)', vmid: '100' },
      node: '(host)',
    })
    expect(body.data[0].error_message).toBe("PVE 500 /nodes/(host)/qemu/100/status/start: storage 'tank' is not available on node '(host)'")
    expect(body.data[0]).toMatchObject({ id: 'a1', action: 'start', resource_id: '100', resource_name: 'web-01' })
    expect(body.data[1]).toEqual({ ...taskRow, resource_id: 'UPID:(host):1:2:3:qmstop:100:root@pam:' })
  })

  it('the provider reads its journal whole', async () => {
    const body = await readJson<any>(await callRoute(GET))

    expect(body.data).toEqual([row, taskRow])
  })
})
