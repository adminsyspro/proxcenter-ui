import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ count: vi.fn(), sync: vi.fn(), revoke: vi.fn(), relay: vi.fn(), unbind: vi.fn() }))
vi.mock('../relay/tokens', () => ({ revokeRelayTokens: (...a: unknown[]) => m.relay(...a) }))
vi.mock('../relay/settings', () => ({
  removeBindingsOfLeavingCluster: (...a: unknown[]) => m.unbind(...a),
  RELAY_BINDINGS_LEFT: { items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete ...'] },
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesUserAccess: { count: (...a: unknown[]) => m.count(...a) } } }))
vi.mock('./service', () => ({
  syncUser: (...a: unknown[]) => m.sync('user', ...a),
  syncCluster: (...a: unknown[]) => m.sync('cluster', ...a),
  syncTenant: (...a: unknown[]) => m.sync('tenant', ...a),
  syncEvery: (...a: unknown[]) => m.sync('every', ...a),
  revokeUser: (...a: unknown[]) => m.revoke('user', ...a),
  revokeEvery: (...a: unknown[]) => m.revoke('every', ...a),
  revokeCluster: (...a: unknown[]) => m.revoke('cluster', ...a),
}))

import { clusterClosed, clusterProjectsChanged, everyoneOut, platformChanged, relayClusterRemoved, rolesChanged, tenantClosed, userLocked, userRightsChanged } from './hooks'

beforeEach(() => {
  m.count.mockReset().mockResolvedValue(1)
  m.sync.mockReset().mockResolvedValue({ checked: 1, failed: 0 })
  m.revoke.mockReset().mockResolvedValue({ checked: 1, failed: 0 })
  m.relay.mockReset().mockResolvedValue({ revoked: 1, callsEnded: 0 })
  m.unbind.mockReset().mockResolvedValue(null)
})

describe('the hooks of the personal kubectl accesses', () => {
  it('stop at one count when nobody holds an access', async () => {
    m.count.mockResolvedValue(0)
    expect(await userRightsChanged('u1')).toEqual({ checked: 0, failed: 0 })
    expect(m.count).toHaveBeenCalledWith({ where: { userId: 'u1' } })
    expect(m.sync).not.toHaveBeenCalled()
  })

  it('follow a change of rights, of a project, of a role, of the platform', async () => {
    await userRightsChanged('u1')
    expect(m.sync).toHaveBeenLastCalledWith('user', 'u1', 'rights changed')
    await clusterProjectsChanged('c1')
    expect(m.count).toHaveBeenLastCalledWith({ where: { clusterId: 'c1' } })
    expect(m.sync).toHaveBeenLastCalledWith('cluster', 'c1', 'project changed')
    await rolesChanged()
    expect(m.sync).toHaveBeenLastCalledWith('every', 'role changed')
    await platformChanged()
    expect(m.sync).toHaveBeenLastCalledWith('every', 'platform setting changed')
  })

  it('take accesses back when an account, everyone or a cluster is closed', async () => {
    await userLocked('u1', 'sessions revoked')
    expect(m.revoke).toHaveBeenLastCalledWith('user', 'u1', 'sessions revoked')
    await everyoneOut()
    expect(m.revoke).toHaveBeenLastCalledWith('every', 'every session revoked')
    await tenantClosed('t1', 'tenant suspended')
    expect(m.count).toHaveBeenLastCalledWith({ where: { tenantId: 't1' } })
    expect(m.sync).toHaveBeenLastCalledWith('tenant', 't1', 'tenant suspended')
    await clusterClosed('c1', 'cluster removed')
    expect(m.revoke).toHaveBeenLastCalledWith('cluster', 'c1', 'cluster removed')
  })

  it('never throw: the action that called them goes on', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.count.mockRejectedValue(new Error('db down'))
    expect(await userLocked('u1', 'x')).toEqual({ checked: 0, failed: 0 })
    m.count.mockResolvedValue(1)
    m.sync.mockRejectedValue(new Error('boom'))
    expect(await userRightsChanged('u1')).toEqual({ checked: 0, failed: 0 })
    expect(quiet).toHaveBeenCalledTimes(2)
    quiet.mockRestore()
  })

  it('take the kubectl relay tokens back with the account, everyone or the cluster, even when nobody holds a personal access', async () => {
    m.count.mockResolvedValue(0)
    await userLocked('u1', 'sessions revoked')
    expect(m.relay).toHaveBeenLastCalledWith({ userId: 'u1' }, 'sessions revoked')
    await everyoneOut()
    expect(m.relay).toHaveBeenLastCalledWith({}, 'every session revoked')
    await relayClusterRemoved('t1', 'c1', false)
    expect(m.relay).toHaveBeenLastCalledWith({ clusterId: 'c1' }, 'cluster removed')
    // A change of rights is read again at the relay's next call: nothing to take back.
    await userRightsChanged('u1')
    expect(m.relay).toHaveBeenCalledTimes(3)
  })

  it('go on when the relay tokens could not be taken back', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.relay.mockRejectedValue(new Error('db down'))
    await userLocked('u1', 'x')
    expect(m.revoke).toHaveBeenLastCalledWith('user', 'u1', 'x')
    expect(quiet).toHaveBeenCalledWith('[k8s-relay] revocation failed:', 'db down')
    quiet.mockRestore()
  })

  it('delete the relay bindings of a removed cluster that keeps running, after its tokens, and say what is left', async () => {
    // Its VMs destroyed: nothing to delete in a cluster that is gone.
    expect(await relayClusterRemoved('t1', 'c1', false)).toBeNull()
    expect(m.unbind).not.toHaveBeenCalled()
    expect(await relayClusterRemoved('t1', 'c1', true)).toBeNull()
    expect(m.unbind).toHaveBeenCalledWith('t1', 'c1')
    expect(m.relay.mock.invocationCallOrder.at(-1)!).toBeLessThan(m.unbind.mock.invocationCallOrder[0])
    m.unbind.mockResolvedValue({ items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete x'] })
    expect(await relayClusterRemoved('t1', 'c1', true)).toEqual({ items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete x'] })
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.unbind.mockRejectedValue(new Error('db down'))
    expect(await relayClusterRemoved('t1', 'c1', true)).toMatchObject({ items: ['relay_bindings'] })
    expect(quiet).toHaveBeenCalledWith('[k8s-relay] bindings of the removed cluster not deleted:', 'db down')
    quiet.mockRestore()
  })
})
