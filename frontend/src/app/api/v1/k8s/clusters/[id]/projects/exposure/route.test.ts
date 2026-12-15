import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const setMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => permMock(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => tenantMock() }))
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
})

describe('PATCH projects/exposure', () => {
  it('saves the setting with k8s.manage on the whole cluster, and audits what it was', async () => {
    const res = await patch({ nodePort: true, loadBalancer: true })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ memberExposure: { nodePort: true, loadBalancer: true } })
    expect(permMock).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(setMock).toHaveBeenCalledWith('t1', 'c1', { nodePort: true, loadBalancer: true })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', resourceType: 'kubernetesCluster', resourceId: 'c1', status: 'success',
      details: { memberExposure: { nodePort: true, loadBalancer: true }, before: { nodePort: false, loadBalancer: true } },
    }))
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
