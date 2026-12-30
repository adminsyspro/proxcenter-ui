/**
 * Auto-HA settings are stored per connection, so their writes are judged on
 * node.manage over ("connection", id) for every caller. An API token limited
 * to connection c1 must not rewrite (or apply) the Auto-HA of c2: the guard
 * refuses it on the path connection. A session holding node.manage on one
 * node only is refused too. Real route, real guard, real perimeter
 * resolution; only the principal, the tenant, settings, RBAC and Proxmox are
 * stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'


// The IaaS tenant gate of this route is covered by lib/tenant/iaasGuard.routes.test.ts (roadmap#189).
vi.mock("@/lib/tenant/iaasGuard", () => ({ denyIaasTenant: async () => null }))

const {
  headersMock, getPrincipalMock, infraMock, checkPermissionMock, creatorMock, auditMock, getSettingMock, setSettingMock, pveFetchMock, connectionMock,
} = vi.hoisted(() => ({
  headersMock: vi.fn<() => Promise<Headers>>(),
  getPrincipalMock: vi.fn<(...a: any[]) => Promise<any>>(),
  infraMock: vi.fn<(...a: any[]) => Promise<any>>(),
  checkPermissionMock: vi.fn<(...a: any[]) => Promise<Response | null>>(),
  creatorMock: vi.fn<(...a: any[]) => Promise<boolean>>(),
  auditMock: vi.fn<(...a: any[]) => Promise<string>>(),
  getSettingMock: vi.fn<(...a: any[]) => Promise<any>>(),
  setSettingMock: vi.fn<(...a: any[]) => Promise<void>>(),
  pveFetchMock: vi.fn<(...a: any[]) => Promise<any>>(),
  connectionMock: vi.fn<(...a: any[]) => Promise<any>>(),
}))

vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('@/lib/auth/principal', async io => ({
  ...await io<typeof import('@/lib/auth/principal')>(),
  getPrincipal: (...a: any[]) => getPrincipalMock(...a),
}))
vi.mock('@/lib/api-tokens/creatorCheck', () => ({ creatorStillHolds: (...a: any[]) => creatorMock(...a) }))
vi.mock('@/lib/tenant/infraScope', async io => ({
  ...await io<typeof import('@/lib/tenant/infraScope')>(),
  getTenantInfrastructureScope: (...a: any[]) => infraMock(...a),
}))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: async () => 'default',
  getTenantConnectionIds: async () => new Set(['c1', 'c2']),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/connections/getConnection', async io => ({
  ...await io<typeof import('@/lib/connections/getConnection')>(),
  getConnectionById: (...a: any[]) => connectionMock(...a),
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: any[]) => pveFetchMock(...a) }))
vi.mock('@/lib/db/settings', () => ({
  getSetting: (...a: any[]) => getSettingMock(...a),
  setSetting: (...a: any[]) => setSettingMock(...a),
}))
vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: any[]) => checkPermissionMock(...a),
  PERMISSIONS: { NODE_VIEW: 'node.view', NODE_MANAGE: 'node.manage' },
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))

import { PUT } from './route'
import { POST as SYNC } from './sync/route'

const TOKEN = {
  kind: 'token', tokenId: 'tok-a', tenantId: 'default', creatorUserId: 'u-a',
  connectionIds: ['c1'], scopes: ['ha:write'], permissions: new Set(['node.view', 'connection.view', 'node.manage', 'connection.manage']),
}
const SESSION = { kind: 'session', userId: 'u-1', tenantId: 'default' }

function tokenRequest(method: 'PUT' | 'POST', path: string, entry: string) {
  headersMock.mockResolvedValue(new Headers({
    authorization: 'Bearer pxc_abcdefgh_secret', 'x-pxc-method': method, 'x-pxc-path': path, 'x-pxc-entry': entry,
  }))
  return new Request(`http://test.local${path}`, {
    method,
    ...(method === 'PUT' ? { body: JSON.stringify({ enabled: true }), headers: { 'content-type': 'application/json' } } : {}),
  })
}

const params = (id: string) => ({ params: Promise.resolve({ id }) })

beforeEach(() => {
  vi.clearAllMocks()
  getPrincipalMock.mockResolvedValue({ ok: true, principal: TOKEN })
  infraMock.mockResolvedValue({ kind: 'provider' })
  creatorMock.mockResolvedValue(true)
  checkPermissionMock.mockResolvedValue(null)
  auditMock.mockResolvedValue('audit-1')
  getSettingMock.mockResolvedValue({ enabled: true, state: 'started' })
  pveFetchMock.mockResolvedValue([])
  connectionMock.mockImplementation(async (id: string) => ({ id, baseUrl: 'https://pve', apiToken: 't' }))
})

describe('Auto-HA writes with an API token limited to c1', () => {
  it('PUT auto-ha of c2: 403, nothing stored', async () => {
    const res = await PUT(tokenRequest('PUT', '/api/v1/connections/c2/ha/auto-ha', 'ha-auto-update'), params('c2'))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Connection not in token scope', connection: 'c2' })
    expect(checkPermissionMock).not.toHaveBeenCalled()
    expect(setSettingMock).not.toHaveBeenCalled()
  })

  it('POST auto-ha/sync of c2: 403, Proxmox untouched', async () => {
    const res = await SYNC(tokenRequest('POST', '/api/v1/connections/c2/ha/auto-ha/sync', 'ha-auto-sync'), params('c2'))

    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('PUT auto-ha of c1 is judged on the connection, and stored', async () => {
    const res = await PUT(tokenRequest('PUT', '/api/v1/connections/c1/ha/auto-ha', 'ha-auto-update'), params('c1'))

    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('node.manage', 'connection', 'c1')
    expect(setSettingMock).toHaveBeenCalledWith('auto_ha:c1', 'default', expect.objectContaining({ enabled: true }))
  })

  it('POST auto-ha/sync of c1 is judged on the connection', async () => {
    const res = await SYNC(tokenRequest('POST', '/api/v1/connections/c1/ha/auto-ha/sync', 'ha-auto-sync'), params('c1'))

    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('node.manage', 'connection', 'c1')
  })

})

describe('Auto-HA writes with a session', () => {
  const sessionPut = () => PUT(new Request('http://test.local/api/v1/connections/c2/ha/auto-ha', {
    method: 'PUT', body: JSON.stringify({ enabled: false }), headers: { 'content-type': 'application/json' },
  }), params('c2'))
  const sessionSync = () => SYNC(new Request('http://test.local/x', { method: 'POST' }), params('c2'))

  beforeEach(() => {
    getPrincipalMock.mockResolvedValue({ ok: true, principal: SESSION })
  })

  it('a node-scoped node.manage holder is refused: nothing stored, Proxmox untouched', async () => {
    // scopeMatches: a node-scoped grant never matches a "connection" resource.
    checkPermissionMock.mockImplementation(async (_perm: string, resourceType?: string) =>
      resourceType === 'connection' ? Response.json({ error: 'Permission denied: node.manage' }, { status: 403 }) : null)

    expect((await sessionPut()).status).toBe(403)
    expect((await sessionSync()).status).toBe(403)
    expect(setSettingMock).not.toHaveBeenCalled()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('a connection the tenant does not own reads as absent, and nothing is read nor stored', async () => {
    connectionMock.mockRejectedValue(new Error('Connection not found: c2'))
    for (const answer of [await sessionPut(), await sessionSync()]) {
      expect(answer.status).toBe(404)
      expect(await answer.json()).toEqual({ error: 'Connection not found' })
    }
    expect(getSettingMock).not.toHaveBeenCalled()
    expect(setSettingMock).not.toHaveBeenCalled()
  })

  it('a connection-scoped holder writes and applies the Auto-HA of that connection', async () => {
    const res = await sessionPut()

    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('node.manage', 'connection', 'c2')
    expect(setSettingMock).toHaveBeenCalledWith('auto_ha:c2', 'default', expect.objectContaining({ enabled: false }))
    expect((await sessionSync()).status).toBe(200)
    expect(checkPermissionMock).toHaveBeenLastCalledWith('node.manage', 'connection', 'c2')
  })
})
