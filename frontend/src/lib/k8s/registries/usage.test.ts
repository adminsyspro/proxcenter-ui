import { describe, it, expect, vi, beforeEach } from 'vitest'

const listClustersMock = vi.fn()
const getWithCredMock = vi.fn()
const listImagesMock = vi.fn()
vi.mock('../repository', () => ({
  listClusters: (...a: any[]) => listClustersMock(...a),
  getClusterWithCredential: (...a: any[]) => getWithCredMock(...a),
}))
vi.mock('../orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('../server/registryOps', () => ({ listWorkloadImages: (...a: any[]) => listImagesMock(...a) }))

import { tenantImageIndex, usesOfRegistry, clearImageIndex, USAGE_TTL_MS } from './usage'

const w = (image: string, name = 'web') => ({ kind: 'deployment', namespace: 'shop', name, container: 'c', image })

beforeEach(() => {
  clearImageIndex()
  listClustersMock.mockReset().mockResolvedValue([{ id: 'c1', name: 'prod' }, { id: 'c2', name: 'dev' }])
  getWithCredMock.mockReset().mockImplementation(async (_t: string, id: string) => ({ row: { id, credentialVersion: 1 }, credential: {} }))
  listImagesMock.mockReset().mockImplementation(async (input: { clusterId: string }) =>
    input.clusterId === 'c1'
      ? { ok: true, value: { images: [w('harbor.lab/proj/web:1'), w('nginx', 'proxy'), w('not an image')], truncated: false } }
      : { ok: false, errorCode: 'unreachable' },
  )
})

describe('tenantImageIndex', () => {
  it('reads each cluster once, keeps a failed cluster with its reason', async () => {
    const index = await tenantImageIndex('t1')
    expect(index.clusters).toEqual([
      { clusterId: 'c1', clusterName: 'prod', ok: true, truncated: false },
      { clusterId: 'c2', clusterName: 'dev', ok: false, truncated: false, error: 'unreachable' },
    ])
    expect(index.images.map(i => `${i.host}/${i.repository}`)).toEqual(['harbor.lab/proj/web', 'docker.io/library/nginx'])
  })
  it('serves the same reading within the TTL, a refresh after 5 s, a new one after the TTL', async () => {
    const t0 = 1_000_000
    await tenantImageIndex('t1', false, t0)
    await tenantImageIndex('t1', false, t0 + 1000)
    await tenantImageIndex('t1', true, t0 + 2000)
    expect(listClustersMock).toHaveBeenCalledTimes(1)
    await tenantImageIndex('t1', true, t0 + 6000)
    expect(listClustersMock).toHaveBeenCalledTimes(2)
    await tenantImageIndex('t1', false, t0 + 6000 + USAGE_TTL_MS)
    expect(listClustersMock).toHaveBeenCalledTimes(3)
    await tenantImageIndex('t2', false, t0 + 6000 + USAGE_TTL_MS)
    expect(listClustersMock).toHaveBeenCalledTimes(4)
  })
  it('a failed reading is not kept', async () => {
    listClustersMock.mockRejectedValueOnce(new Error('db'))
    await expect(tenantImageIndex('t1')).rejects.toThrow('db')
    await Promise.resolve()
    await tenantImageIndex('t1')
    expect(listClustersMock).toHaveBeenCalledTimes(2)
  })
})

describe('usesOfRegistry', () => {
  it('groups the uses by repository of the registry host only', async () => {
    const index = await tenantImageIndex('t1')
    expect(usesOfRegistry(index, 'Harbor.Lab')).toEqual({
      'proj/web': [{ clusterId: 'c1', clusterName: 'prod', kind: 'deployment', namespace: 'shop', name: 'web', container: 'c', image: 'harbor.lab/proj/web:1', tag: '1' }],
    })
    expect(Object.keys(usesOfRegistry(index, 'registry-1.docker.io'))).toEqual(['library/nginx'])
  })
})
