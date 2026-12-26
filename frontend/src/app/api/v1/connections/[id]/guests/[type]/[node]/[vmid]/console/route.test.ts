/**
 * POST /api/v1/connections/[id]/guests/[type]/[node]/[vmid]/console: open a
 * noVNC session. Every attempt is journaled under the ProxCenter user, with
 * the PVE UPID but never the session secrets (roadmap#41).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  pveFetch: vi.fn(),
  getConnectionById: vi.fn(),
  checkPermission: vi.fn(),
  audit: vi.fn(),
  getTenantInfrastructureScope: vi.fn(),
}))

vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-1' }))
vi.mock('@/lib/tenant/infraScope', async io => ({
  ...await io<typeof import('@/lib/tenant/infraScope')>(),
  getTenantInfrastructureScope: (...a: unknown[]) => m.getTenantInfrastructureScope(...a),
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => m.pveFetch(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.getConnectionById(...a) }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: unknown[]) => m.checkPermission(...a),
  buildVmResourceId: (id: string, node: string, type: string, vmid: string) => `${id}:${node}:${type}:${vmid}`,
  PERMISSIONS: { VM_CONSOLE: 'vm.console' },
}))
vi.mock('@/lib/audit', async () => {
  // audit() flips the request's audit scope so withAudit() adds no row of its
  // own (#1105); the stand-in must do the same or every explicit row doubles.
  const { markAuditExplicit } = await vi.importActual<typeof import('@/lib/audit/scope')>('@/lib/audit/scope')
  return { audit: (...a: unknown[]) => { markAuditExplicit(); return m.audit(...a) } }
})

import { POST } from './route'
import { PveLicenseExcludedError } from '@/lib/license/exclusions'

// The grant of the console (roadmap#298) is built from the request's session: lib/console/rightsCheck.test.ts covers it.
const grantMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/console/rightsCheck', () => ({ createConsoleGrant: (...a: unknown[]) => grantMock(...a) }))
const GRANT = { id: 'grant-1', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'guest' }, openedAt: 1 }
beforeEach(() => { grantMock.mockReset(); grantMock.mockResolvedValue(GRANT) })

const PARAMS = { id: 'c1', type: 'qemu', node: 'pve1', vmid: '100' }
const call = (params: Record<string, string> = PARAMS) => callRoute(POST as any, { method: 'POST', params })
const UPID = 'UPID:pve1:00001234:00ABCDEF:65000000:vncproxy:100:proxcenter@pve!api:'

beforeEach(() => {
  vi.clearAllMocks()
  m.checkPermission.mockResolvedValue(null)
  m.getTenantInfrastructureScope.mockResolvedValue({ kind: 'provider' })
  m.audit.mockResolvedValue('a1')
  m.getConnectionById.mockResolvedValue({ id: 'c1', name: 'ml5-cl01', baseUrl: 'https://pve1:8006', apiToken: 'secret-token', insecureDev: false })
  m.pveFetch.mockResolvedValue({ port: '5900', ticket: 'PVEVNC:SECRET', cert: 'CERT', upid: UPID, user: 'proxcenter@pve!api' })
})

describe('POST .../console audit', () => {
  it('journals a successful open with the UPID and no session secret', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(m.audit).toHaveBeenCalledTimes(1)
    const entry = m.audit.mock.calls[0][0]
    expect(entry).toMatchObject({
      action: 'console.open',
      category: 'vms',
      resourceType: 'qemu',
      resourceId: '100',
      status: 'success',
      details: { connectionId: 'c1', connectionName: 'ml5-cl01', node: 'pve1', upid: UPID },
    })
    const serialized = JSON.stringify(entry)
    for (const secret of ['PVEVNC:SECRET', 'CERT', 'secret-token', '5900']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('files a container console under containers', async () => {
    await call({ ...PARAMS, type: 'lxc' })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ category: 'containers', resourceType: 'lxc' }))
  })

  it('journals a failure when Proxmox refuses the vncproxy call', async () => {
    m.pveFetch.mockRejectedValueOnce(new Error('VM 100 not running'))
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'VM 100 not running' })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'console.open',
      status: 'failure',
      errorMessage: 'VM 100 not running',
      details: expect.not.objectContaining({ upid: expect.anything() }),
    }))
  })

  it('answers 403 with its code on a cluster outside the license, so noVNC stops retrying (roadmap#58)', async () => {
    m.pveFetch.mockRejectedValueOnce(new PveLicenseExcludedError('c1'))
    const res = await call()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: 'This cluster is outside the license: ProxCenter refuses any change on it.',
      code: 'CONNECTION_LICENSE_EXCLUDED',
    })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'console.open', status: 'failure' }))
  })

  it('journals a failure when the connection is gone', async () => {
    m.getConnectionById.mockResolvedValueOnce(null)
    expect((await call()).status).toBe(404)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', errorMessage: 'Connection not found' }))
    expect(m.pveFetch).not.toHaveBeenCalled()
  })

  it('still opens the console when the journal write fails', async () => {
    m.audit.mockRejectedValueOnce(new Error('db down'))
    expect((await call()).status).toBe(200)
  })

  describe('vDC session confinement', () => {
    const iaas = () => ({
      kind: 'iaas',
      vdcScope: {
        connectionIds: new Set(['c1']),
        nodesByConnection: new Map([['c1', new Set(['pve1'])]]),
        poolsByConnection: new Map([['c1', new Set(['pool-1'])]]),
      },
    })
    const VNC = { port: '5900', ticket: 'PVEVNC:SECRET', cert: 'CERT', upid: UPID }
    const cluster = (pool: string) =>
      m.pveFetch.mockImplementation(async (_conn: unknown, path: string) =>
        path === '/cluster/resources?type=vm' ? [{ vmid: 100, type: 'qemu', node: 'pve1', pool }] : VNC)

    it('opens the console of a guest inside the tenant pools', async () => {
      m.getTenantInfrastructureScope.mockResolvedValue(iaas())
      cluster('pool-1')
      expect((await call()).status).toBe(200)
      expect(m.pveFetch.mock.calls.map(c => c[1])).toEqual(['/cluster/resources?type=vm', '/nodes/pve1/qemu/100/vncproxy'])
    })

    it('answers what the console page uses, without the address of the host', async () => {
      m.getTenantInfrastructureScope.mockResolvedValue(iaas())
      cluster('pool-1')
      const { data } = await (await call()).json()
      expect(data).toMatchObject({ wsUrl: `/ws/console/${data.sessionId}`, password: 'PVEVNC:SECRET' })
      expect(data).not.toHaveProperty('novncUrl')
      expect(JSON.stringify(data)).not.toContain('8006')
    })

    it.each([{ kind: 'provider' }, { kind: 'msp', connectionIds: new Set(['c1']) }])('keeps the Proxmox link for $kind', async infra => {
      m.getTenantInfrastructureScope.mockResolvedValue(infra)
      expect((await (await call()).json()).data.novncUrl).toMatch(/^https:\/\/pve1:8006\//)
    })

    it('refuses a guest outside the tenant pools, journals the refusal and asks Proxmox for no ticket', async () => {
      m.getTenantInfrastructureScope.mockResolvedValue(iaas())
      cluster('provider')
      const res = await call()
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'Guest not found' })
      expect(m.pveFetch.mock.calls.map(c => c[1])).toEqual(['/cluster/resources?type=vm'])
      expect(m.audit).toHaveBeenCalledTimes(1)
      expect(m.audit.mock.calls[0][0]).toMatchObject({
        action: 'console.open', status: 'failure', errorMessage: 'Guest outside your vDC scope',
        details: { connectionId: 'c1', connectionName: 'ml5-cl01', node: 'pve1' },
      })
    })

    it('refuses when the vDC scope cannot be verified', async () => {
      m.getTenantInfrastructureScope.mockRejectedValue(new Error('db down'))
      expect((await call()).status).toBe(503)
      expect(m.pveFetch).not.toHaveBeenCalled()
    })
  })

  it('leaves an RBAC refusal to checkPermission without opening anything', async () => {
    m.checkPermission.mockResolvedValueOnce(NextResponse.json({ error: 'denied' }, { status: 403 }))
    expect((await call()).status).toBe(403)
    expect(m.checkPermission).toHaveBeenCalledWith('vm.console', 'vm', 'c1:pve1:qemu:100')
    expect(m.pveFetch).not.toHaveBeenCalled()
    // The route never reached its own audit(): the refusal row is withAudit()'s.
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit.mock.calls[0][0]).toMatchObject({
      action: 'console.open', category: 'vms', resourceType: 'qemu', resourceId: '100', status: 'failure', errorMessage: 'denied',
      details: expect.objectContaining({ method: 'POST', httpStatus: 403, params: PARAMS }),
    })
  })
})

describe('the grant of the noVNC console (roadmap#298)', () => {
  it('keeps who opened the console, on what, with the upstream session', async () => {
    const { consumeConsoleSession } = await import('./route')
    const body = await (await call()).json()
    expect(grantMock).toHaveBeenCalledWith(expect.any(Request), { kind: 'guest', connectionId: 'c1', node: 'pve1', type: 'qemu', vmid: '100' })
    expect(consumeConsoleSession(body.data.sessionId)?.grant).toEqual(GRANT)
    expect(body.data).not.toHaveProperty('grant')
  })

  it('opens no console for a caller without a server-side session, and journals the refusal', async () => {
    grantMock.mockResolvedValueOnce(null)
    const res = await call()
    expect(res.status).toBe(401)
    expect(m.pveFetch).not.toHaveBeenCalled()
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'console.open', status: 'failure', errorMessage: 'Session not valid' }))
  })
})
