import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const { gateMock, permissionMock, listMock, limitMock, auditMock } = vi.hoisted(() => ({
  gateMock: vi.fn(), permissionMock: vi.fn(), listMock: vi.fn(), limitMock: vi.fn(), auditMock: vi.fn(),
}))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: () => gateMock() }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: (p: string) => permissionMock(p),
  PERMISSIONS: { ADMIN_SETTINGS_VIEW: 'admin.settings.view', ADMIN_SETTINGS_VDCS: 'admin.settings.vdcs' },
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: any, handler: any) => handler }))
vi.mock('@/lib/vdc/openNics', () => ({ listOpenNics: () => listMock(), limitOpenNics: (t: any) => limitMock(t) }))

import { GET, POST } from './route'

const NIC = { connectionId: 'c1', vmid: 101, nic: 'net0' }
const forbidden = () => new Response('{}', { status: 403 })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  gateMock.mockReset().mockResolvedValue(null)
  permissionMock.mockReset().mockResolvedValue(null)
  auditMock.mockReset().mockResolvedValue({})
  listMock.mockReset().mockResolvedValue({ nics: [NIC], unread: [] })
  limitMock.mockReset().mockResolvedValue({ limited: 1, failed: ['dns (102)'] })
})

describe('admin/vdcs/open-nics', () => {
  it('lists the open NICs to the provider', async () => {
    const res = await callRoute(GET as any, {})
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ data: { nics: [NIC], unread: [] } })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.view')
  })

  it('limits the chosen NICs and records it', async () => {
    const res = await callRoute(POST as any, { method: 'POST', body: { nics: [{ ...NIC, node: 'x' }] } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ data: { limited: 1, failed: ['dns (102)'] } })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.vdcs')
    expect(limitMock).toHaveBeenCalledWith([NIC])
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      category: 'security', details: expect.objectContaining({ nics: [NIC], limited: 1, failed: ['dns (102)'] }),
    }))
  })

  it.each([
    ['nothing', {}], ['an empty list', { nics: [] }], ['a null entry', { nics: [null] }],
    ['a key that is not a NIC', { nics: [{ ...NIC, nic: 'description' }] }],
    ['a VMID that is not a number', { nics: [{ ...NIC, vmid: '101/../900' }] }],
    ['no cluster', { nics: [{ ...NIC, connectionId: '' }] }],
    ['too many NICs', { nics: Array.from({ length: 1001 }, () => NIC) }],
  ])('refuses %s', async (_label, body) => {
    expect((await callRoute(POST as any, { method: 'POST', body })).status).toBe(400)
    expect(limitMock).not.toHaveBeenCalled()
  })

  it('refuses a tenant and a user without the right, before any read', async () => {
    for (const mock of [gateMock, permissionMock]) {
      mock.mockResolvedValueOnce(forbidden()).mockResolvedValueOnce(forbidden())
      expect((await callRoute(GET as any, {})).status).toBe(403)
      expect((await callRoute(POST as any, { method: 'POST', body: { nics: [NIC] } })).status).toBe(403)
    }
    expect(listMock).not.toHaveBeenCalled()
    expect(limitMock).not.toHaveBeenCalled()
  })

  it('answers 500 when the database cannot be read', async () => {
    listMock.mockRejectedValue(new Error('db'))
    limitMock.mockRejectedValue(new Error('db'))
    expect((await callRoute(GET as any, {})).status).toBe(500)
    expect((await callRoute(POST as any, { method: 'POST', body: { nics: [NIC] } })).status).toBe(500)
  })
})
