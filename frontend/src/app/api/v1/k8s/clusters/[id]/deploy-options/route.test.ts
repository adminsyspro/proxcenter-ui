import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const scopeMock = vi.fn()
const tenantMock = vi.fn()
const clusterMock = vi.fn()
const optionsMock = vi.fn()
const exposureMock = vi.fn()

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: unknown[]) => scopeMock(...a),
  namespaceInScope: (s: any, ns: string) => s.all || s.namespaces.has(ns),
}))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => tenantMock() }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => clusterMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/deployOptions', () => ({ readDeployOptions: (...a: unknown[]) => optionsMock(...a) }))
vi.mock('@/lib/k8s/projects/exposure', () => ({ getMemberExposure: (...a: unknown[]) => exposureMock(...a) }))

const get = async (q: Record<string, string> = {}) => callRoute((await import('./route')).GET, { params: { id: 'c1' }, searchParams: q })
const typesOf = async (q: Record<string, string> = {}) => ((await readJson(await get(q))) as { serviceTypes: string[] }).serviceTypes
const OPTIONS = { storageClasses: [{ name: 'proxmox', isDefault: true, provisioner: 'csi.proxmox.sinextra.dev', proxmox: true }], ingressClasses: [{ name: 'traefik', isDefault: true }], loadBalancer: true, namespace: null }
const member = { scope: { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] } }

beforeEach(() => {
  scopeMock.mockReset().mockResolvedValue({ scope: { all: true } })
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  clusterMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  optionsMock.mockReset().mockResolvedValue({ ok: true, value: OPTIONS })
  exposureMock.mockReset().mockResolvedValue({ nodePort: false, loadBalancer: true })
})

describe('GET deploy-options', () => {
  it('a manager of the cluster gets the lists and may ask for every Service type the cluster serves', async () => {
    const res = await get({ namespace: 'shop' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ ...OPTIONS, serviceTypes: ['ClusterIP', 'NodePort', 'LoadBalancer'] })
    expect(scopeMock).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(optionsMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'shop')
    expect(exposureMock).not.toHaveBeenCalled()
  })

  it('offers no LoadBalancer on a cluster where nothing would give it an address', async () => {
    optionsMock.mockResolvedValue({ ok: true, value: { ...OPTIONS, loadBalancer: false } })
    expect(await typesOf()).toEqual(['ClusterIP', 'NodePort'])
    expect(optionsMock).toHaveBeenCalledWith({ clusterId: 'c1' }, undefined)
  })

  it('a project member gets the Service types the cluster lets its members have', async () => {
    scopeMock.mockResolvedValue(member)
    expect(await typesOf({ namespace: 'web-prod' })).toEqual(['ClusterIP', 'LoadBalancer'])
    expect(exposureMock).toHaveBeenCalledWith('t1', 'c1')
    exposureMock.mockResolvedValue({ nodePort: true, loadBalancer: false })
    expect(await typesOf({ namespace: 'web-prod' })).toEqual(['ClusterIP', 'NodePort'])
    // Allowed by the setting, but the cluster has nothing behind it: not offered.
    exposureMock.mockResolvedValue({ nodePort: false, loadBalancer: true })
    optionsMock.mockResolvedValue({ ok: true, value: { ...OPTIONS, loadBalancer: false } })
    expect(await typesOf({ namespace: 'web-prod' })).toEqual(['ClusterIP'])
  })

  it('a project member reads the namespaces of its projects only, and nothing is asked of the cluster for another', async () => {
    scopeMock.mockResolvedValue(member)
    for (const namespace of ['kube-system', 'other-team', 'default']) {
      const res = await get({ namespace })
      expect(res.status).toBe(403)
      expect(await readJson(res)).toEqual({ error: 'out_of_project' })
    }
    expect(optionsMock).not.toHaveBeenCalled()
    expect(clusterMock).not.toHaveBeenCalled()
    // Without a namespace: the cluster's classes, no namespace list.
    expect((await get()).status).toBe(200)
    expect(optionsMock).toHaveBeenCalledWith({ clusterId: 'c1' }, undefined)
  })

  it('refuses without the permission or the licence, as its guard does', async () => {
    scopeMock.mockResolvedValue({ response: new Response(JSON.stringify({ error: 'Permission denied: k8s.manage' }), { status: 403 }) })
    expect((await get({ namespace: 'shop' })).status).toBe(403)
    expect(optionsMock).not.toHaveBeenCalled()
  })

  it('refuses a namespace that is not a name, a cluster of another tenant, and passes on a cluster failure', async () => {
    for (const namespace of ['Shop', '../etc', 'a b', 'x'.repeat(64)]) expect((await get({ namespace })).status).toBe(400)
    expect(optionsMock).not.toHaveBeenCalled()
    clusterMock.mockResolvedValue(null)
    expect((await get()).status).toBe(404)
    clusterMock.mockResolvedValue({ row: { id: 'c1', credentialVersion: 1 }, credential: {} })
    for (const [errorCode, status] of [['forbidden', 403], ['unreachable', 502], ['auth_failed', 502], ['not_found', 404]] as const) {
      optionsMock.mockResolvedValue({ ok: false, errorCode })
      const res = await get()
      expect(res.status).toBe(status)
      expect(await readJson(res)).toEqual({ error: errorCode })
    }
    tenantMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await get()).status).toBe(403)
  })
})
