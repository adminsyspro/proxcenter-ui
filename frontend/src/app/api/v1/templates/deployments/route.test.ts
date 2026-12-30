import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ findMany: vi.fn<(...a: any[]) => Promise<any[]>>() }))
vi.mock('@/lib/tenant', () => ({ getSessionPrisma: async () => ({ deployment: { findMany: m.findMany } }) }))
vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, PERMISSIONS: { VM_VIEW: 'vm.view' } }))
const hosts = vi.hoisted(() => ({ value: null as string[] | null }))
vi.mock('@/lib/vdc/hostNames', async io => ({ ...(await io<typeof import('@/lib/vdc/hostNames')>()), tenantHostNames: async () => hosts.value }))

const access = vi.hoisted(() => ({ visible: (_row: any): boolean => true }))
vi.mock('@/lib/templates/deploymentVisibility', () => ({ deploymentCheck: async () => access.visible }))

import { GET } from './route'

beforeEach(() => { m.findMany.mockReset(); hosts.value = null; access.visible = () => true })

describe('GET /api/v1/templates/deployments (roadmap#265)', () => {
  it('lists deployments saved before with a cloud-init password without it', async () => {
    m.findMany.mockResolvedValue([{ id: 'dep-1', config: { downloadStorage: 'local', cloudInit: { ciuser: 'ops', cipassword: 's3cret' } } }, { id: 'dep-2', config: null }])
    const json = await readJson<any>(await callRoute(GET as any, { method: 'GET' }))
    expect(json.data[0].config).toEqual({ downloadStorage: 'local', cloudInit: { ciuser: 'ops' } })
    expect(json.data[1].config).toBeNull()
  })

  it('a vDC tenant reads the recorded error without the host names; the provider reads it whole', async () => {
    const error = "No active storage is available on node 'pve2'."
    m.findMany.mockResolvedValue([{ id: 'dep-1', error, config: null }, { id: 'dep-2', error: null, config: null }])
    expect((await readJson<any>(await callRoute(GET as any, { method: 'GET' }))).data[0].error).toBe(error)

    hosts.value = ['pve1', 'pve2']
    const json = await readJson<any>(await callRoute(GET as any, { method: 'GET' }))
    expect(json.data[0].error).toBe("No active storage is available on node '(host)'.")
    expect(json.data[1].error).toBeNull()
  })

  it('lists only the deployments the caller may follow, and still fills the page', async () => {
    access.visible = row => row.id !== 'dep-1'
    m.findMany.mockResolvedValue([{ id: 'dep-1', config: null }, { id: 'dep-2', config: null }, { id: 'dep-3', config: null }])
    const json = await readJson<any>(await callRoute(GET as any, { method: 'GET', searchParams: { limit: '1' } }))
    expect(json.data.map((d: any) => d.id)).toEqual(['dep-2'])
    expect(m.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 200 }))
  })
})
