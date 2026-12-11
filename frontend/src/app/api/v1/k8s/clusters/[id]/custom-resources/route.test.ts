import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const listMock = vi.fn()
const countMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: (...a: any[]) => gateMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/customResources', () => ({ listCrds: (...a: any[]) => listMock(...a), countCustomObjects: (...a: any[]) => countMock(...a) }))

const crds = [
  { name: 'certificates.cert-manager.io', group: 'cert-manager.io', version: 'v1', kind: 'Certificate', plural: 'certificates', namespaced: true, columns: [] },
  { name: 'ipaddresspools.metallb.io', group: 'metallb.io', version: 'v1beta1', kind: 'IPAddressPool', plural: 'ipaddresspools', namespaced: true, columns: [] },
]
const get = async (url = 'http://localhost/x') => callRoute((await import('./route')).GET, { params: { id: 'c1' }, url })

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue({ ok: true, cluster: { credentialVersion: 3 }, credential: {} })
  listMock.mockReset().mockResolvedValue({ ok: true, value: { crds, truncated: false } })
  countMock.mockReset().mockResolvedValue({ 'certificates.cert-manager.io': 4 })
})

describe('GET custom-resources', () => {
  it('stops at the gate of the cluster, before the cluster is read', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await get()).status).toBe(403)
    expect(gateMock).toHaveBeenCalledWith('c1')
    expect(listMock).not.toHaveBeenCalled()
  })

  it('lists the definitions with how many objects each has, null when unread, in the namespace asked', async () => {
    const res = await get('http://localhost/x?namespace=shop')
    expect(res.status).toBe(200)
    const body: any = await readJson(res)
    expect(body.crds.map((c: any) => [c.name, c.count])).toEqual([['certificates.cert-manager.io', 4], ['ipaddresspools.metallb.io', null]])
    expect(body.truncated).toBe(false)
    expect(listMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 })
    expect(countMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, crds, 'shop')
    await get()
    expect(countMock).toHaveBeenLastCalledWith(expect.anything(), crds, undefined)
  })

  it('answers 403 when the cluster refuses the read, 502 when it cannot be reached', async () => {
    listMock.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    const refused = await get()
    expect(refused.status).toBe(403)
    expect(await readJson(refused)).toEqual({ error: 'forbidden' })
    listMock.mockResolvedValue({ ok: false })
    const down = await get()
    expect(down.status).toBe(502)
    expect(await readJson(down)).toEqual({ error: 'unreachable' })
    expect(countMock).not.toHaveBeenCalled()
  })
})
