import { beforeEach, describe, expect, it, vi } from 'vitest'

const rbac = { listClusterRole: vi.fn(), listClusterRoleBinding: vi.fn(), listRoleForAllNamespaces: vi.fn(), listRoleBindingForAllNamespaces: vi.fn() }
const core = { listServiceAccountForAllNamespaces: vi.fn() }
vi.mock('./client', async () => {
  const { CoreV1Api } = await vi.importActual<typeof import('@kubernetes/client-node')>('@kubernetes/client-node')
  return { buildKubeClient: () => ({ ok: true, makeApiClient: (cls: unknown) => (cls === CoreV1Api ? core : rbac) }) }
})

import { clearAccessCache, getAccessSnapshot } from './access'

const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://k', cred: { type: 'token' as const, value: 't' } }
const forbidden = () => Object.assign(new Error('no'), { code: 403 })
const down = () => Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })

beforeEach(() => {
  clearAccessCache()
  for (const f of [...Object.values(rbac), ...Object.values(core)]) f.mockReset().mockResolvedValue({ items: [{ metadata: { name: 'x' } }] })
})

describe('getAccessSnapshot', () => {
  it('reads the five lists by pages of 500', async () => {
    const s = await getAccessSnapshot(input)
    expect('errorCode' in s).toBe(false)
    expect(rbac.listClusterRole).toHaveBeenCalledWith({ limit: 500 })
    expect(core.listServiceAccountForAllNamespaces).toHaveBeenCalledWith({ limit: 500 })
    if (!('errorCode' in s)) expect(s.clusterRoles).toHaveLength(1)
  })

  it('names a refused list and keeps the others', async () => {
    rbac.listRoleBindingForAllNamespaces.mockRejectedValue(forbidden())
    const s = await getAccessSnapshot(input)
    if ('errorCode' in s) throw new Error('expected a snapshot')
    expect(s.refused).toEqual(['rolebindings'])
    expect(s.roleBindings).toEqual([])
    expect(s.clusterRoleBindings).toHaveLength(1)
  })

  it('says the cluster is unreachable when nothing could be read', async () => {
    for (const f of [...Object.values(rbac), ...Object.values(core)]) f.mockRejectedValue(down())
    expect(await getAccessSnapshot(input)).toEqual({ errorCode: 'unreachable' })
  })

  it('serves a snapshot from the cache for a minute', async () => {
    await getAccessSnapshot(input, 1_000)
    await getAccessSnapshot(input, 50_000)
    expect(rbac.listClusterRole).toHaveBeenCalledTimes(1)
    await getAccessSnapshot(input, 62_000)
    expect(rbac.listClusterRole).toHaveBeenCalledTimes(2)
  })

  it('shares one read between concurrent calls', async () => {
    let release!: () => void
    rbac.listClusterRole.mockImplementation(() => new Promise(r => { release = () => r({ items: [] }) }))
    const a = getAccessSnapshot(input, 1_000)
    const b = getAccessSnapshot(input, 1_000)
    await Promise.resolve()
    release()
    await Promise.all([a, b])
    expect(rbac.listClusterRole).toHaveBeenCalledTimes(1)
  })

  it('rereads on refresh, but not more than once every 10 s', async () => {
    await getAccessSnapshot(input, 1_000)
    await getAccessSnapshot(input, 5_000, true)
    expect(rbac.listClusterRole).toHaveBeenCalledTimes(1)
    await getAccessSnapshot(input, 12_000, true)
    expect(rbac.listClusterRole).toHaveBeenCalledTimes(2)
  })

  it('tells a refusal from a list it could not read', async () => {
    rbac.listRoleForAllNamespaces.mockRejectedValue(down())
    rbac.listRoleBindingForAllNamespaces.mockRejectedValue(forbidden())
    const s = await getAccessSnapshot(input)
    if ('errorCode' in s) throw new Error('expected a snapshot')
    expect(s.refused).toEqual(['rolebindings'])
    expect(s.failed).toEqual(['roles'])
  })

  it('keeps only what the computation reads of each object', async () => {
    rbac.listClusterRole.mockResolvedValue({ items: [{ metadata: { name: 'r', managedFields: [{ big: 'x' }], annotations: { a: 'b' } }, rules: [{ verbs: ['get'] }], aggregationRule: { clusterRoleSelectors: [] } }] })
    const s = await getAccessSnapshot(input)
    if ('errorCode' in s) throw new Error('expected a snapshot')
    expect(s.clusterRoles[0]).toEqual({ metadata: { name: 'r' }, rules: [{ verbs: ['get'] }] })
  })
})

