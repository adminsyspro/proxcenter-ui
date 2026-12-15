import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const setMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
const syncMock = vi.fn()
// The cluster access as requireHelmCluster gives it: the permission, then the tenant.
vi.mock('@/lib/k8s/helm/routeAccess', () => ({
  requireHelmCluster: async (id: string, perm: string) => {
    const denied = await permMock(perm, id)
    if (denied) return { ok: false, response: denied }
    const t = await tenantMock()
    if (!t.ok) return { ok: false, response: t.response }
    return { ok: true, tenantId: t.tenantId, clusterId: id, input: { clusterId: id } }
  },
}))
vi.mock('@/lib/k8s/policies/settings', () => ({ resyncExposureRule: (...a: unknown[]) => syncMock(...a) }))
vi.mock('@/lib/k8s/projects/exposure', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/projects/exposure')>()),
  getMemberExposure: (...a: unknown[]) => getMock(...a),
  setMemberExposure: (...a: unknown[]) => setMock(...a),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

const patch = async (body: unknown) => callRoute((await import('./route')).PATCH, { params: { id: 'c1' }, body: body as Record<string, unknown> })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getMock.mockReset().mockResolvedValue({ nodePort: false, loadBalancer: true })
  setMock.mockReset().mockResolvedValue(true)
  auditMock.mockReset().mockResolvedValue('a1')
  syncMock.mockReset().mockResolvedValue('skipped')
})

describe('PATCH projects/exposure', () => {
  it('saves the setting with k8s.manage on the whole cluster, and audits what it was', async () => {
    const res = await patch({ nodePort: true, loadBalancer: true })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ memberExposure: { nodePort: true, loadBalancer: true }, policySync: 'skipped' })
    expect(permMock).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(setMock).toHaveBeenCalledWith('t1', 'c1', { nodePort: true, loadBalancer: true })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', resourceType: 'kubernetesCluster', resourceId: 'c1', status: 'success',
      details: { memberExposure: { nodePort: true, loadBalancer: true }, before: { nodePort: false, loadBalancer: true } },
    }))
  })

  it('writes the Kyverno rule that follows the setting first, with the new setting, then keeps it', async () => {
    syncMock.mockResolvedValue('synced')
    const res = await patch({ nodePort: false, loadBalancer: false })
    expect(await readJson(res)).toEqual({ memberExposure: { nodePort: false, loadBalancer: false }, policySync: 'synced' })
    expect(syncMock).toHaveBeenCalledWith('t1', 'c1', { clusterId: 'c1' }, { nodePort: false, loadBalancer: false })
    expect(syncMock.mock.invocationCallOrder[0]).toBeLessThan(setMock.mock.invocationCallOrder[0])
    expect(auditMock.mock.calls[0][0].details.policySync).toBe('synced')
  })

  it('keeps nothing when the cluster\'s rule could not be written, and audits the failure', async () => {
    for (const fail of [() => syncMock.mockResolvedValue('failed'), () => syncMock.mockRejectedValue(new Error('down'))]) {
      fail(); setMock.mockClear(); auditMock.mockClear()
      const res = await patch({ nodePort: false, loadBalancer: false })
      expect(res.status).toBe(502)
      expect(await readJson(res)).toEqual({ error: 'policy_sync_failed' })
      expect(setMock).not.toHaveBeenCalled()
      expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: expect.objectContaining({ policySync: 'failed' }) }))
    }
  })

  it('a project member, who holds k8s.manage in its project only, never changes it', async () => {
    permMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Permission denied: k8s.manage' }), { status: 403 }))
    expect((await patch({ nodePort: true, loadBalancer: true })).status).toBe(403)
    expect(setMock).not.toHaveBeenCalled()
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('refuses a body that is not the two switches, and a cluster that is not the tenant\'s', async () => {
    expect((await patch({ nodePort: 'yes', loadBalancer: true })).status).toBe(400)
    expect((await patch({})).status).toBe(400)
    expect(setMock).not.toHaveBeenCalled()
    setMock.mockResolvedValue(false)
    expect((await patch({ nodePort: true, loadBalancer: true })).status).toBe(404)
    expect(auditMock).not.toHaveBeenCalled()
    tenantMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await patch({ nodePort: true, loadBalancer: true })).status).toBe(403)
  })
})
