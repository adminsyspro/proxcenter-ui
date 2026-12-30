import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  update: vi.fn(), me: vi.fn(), others: vi.fn(), withCred: vi.fn(), can: vi.fn(), ensure: vi.fn(), remove: vi.fn(), forget: vi.fn(), revoke: vi.fn(),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesCluster: { updateMany: (...a: unknown[]) => m.update(...a), findUnique: (...a: unknown[]) => m.me(...a), count: (...a: unknown[]) => m.others(...a) } } }))
vi.mock('../repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.withCred(...a) }))
vi.mock('../orchestrator', () => ({ credToInput: (a: unknown) => a }))
vi.mock('../server/relayBindings', () => ({
  canImpersonate: (...a: unknown[]) => m.can(...a), ensureClusterBindings: (...a: unknown[]) => m.ensure(...a), removeRelayBindings: (...a: unknown[]) => m.remove(...a),
  RELAY_LABEL: 'proxcenter.io/kubectl-relay',
}))
vi.mock('./bindingCache', () => ({ forgetClusterBindings: (...a: unknown[]) => m.forget(...a) }))
vi.mock('./tokens', () => ({ revokeRelayTokens: (...a: unknown[]) => m.revoke(...a) }))

import { disableRelay, enableRelay, removeBindingsOfLeavingCluster, validRetentionDays } from './settings'

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.withCred.mockResolvedValue({ row: { credentialVersion: 1 }, credential: {} })
  m.can.mockResolvedValue({ ok: true, value: true })
  m.ensure.mockResolvedValue({ ok: true, value: true })
  m.remove.mockResolvedValue({ ok: true, value: 4 })
  m.revoke.mockResolvedValue({ revoked: 2, callsEnded: 1 })
  m.me.mockResolvedValue({ clusterUid: 'uid-1', apiServerUrl: 'https://k:6443' })
  m.others.mockResolvedValue(0)
})

describe('enableRelay', () => {
  it('checks the right to impersonate, writes the cluster bindings, then turns the relay on', async () => {
    expect(await enableRelay('acme', 'c1')).toEqual({ ok: true })
    expect(m.can).toHaveBeenCalled()
    expect(m.ensure).toHaveBeenCalled()
    expect(m.forget).toHaveBeenCalledWith('c1')
    expect(m.update).toHaveBeenCalledWith({ where: { id: 'c1', tenantId: 'acme' }, data: { relayEnabled: true } })
  })

  it.each([
    ['the cluster refuses impersonation', () => m.can.mockResolvedValue({ ok: true, value: false }), 'impersonate_forbidden'],
    ['the review itself is forbidden', () => m.can.mockResolvedValue({ ok: false, errorCode: 'forbidden' }), 'impersonate_forbidden'],
    ['the cluster does not answer', () => m.can.mockResolvedValue({ ok: false, errorCode: 'unreachable' }), 'unreachable'],
    ['the bindings cannot be written', () => m.ensure.mockResolvedValue({ ok: false, errorCode: 'forbidden' }), 'impersonate_forbidden'],
    ['the cluster is gone', () => m.withCred.mockResolvedValue(null), 'not_found'],
  ])('stays off when %s', async (_n, setup, error) => {
    setup()
    expect(await enableRelay('acme', 'c1')).toEqual({ ok: false, error })
    expect(m.update).not.toHaveBeenCalled()
  })
})

describe('disableRelay', () => {
  it('turns the relay off first, then takes every token back and deletes the bindings', async () => {
    const order: string[] = []
    m.update.mockImplementation(async () => { order.push('off') })
    m.revoke.mockImplementation(async () => { order.push('revoke'); return { revoked: 2, callsEnded: 1 } })
    m.remove.mockImplementation(async () => { order.push('unbind'); return { ok: true, value: 4 } })
    expect(await disableRelay('acme', 'c1')).toEqual({ revoked: 2, bindingsRemoved: 4 })
    expect(order).toEqual(['off', 'revoke', 'unbind'])
    expect(m.revoke).toHaveBeenCalledWith({ clusterId: 'c1' }, 'kubectl relay turned off')
  })

  it('stays off when the cluster could not be told', async () => {
    m.remove.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await disableRelay('acme', 'c1')).toEqual({ revoked: 2, bindingsRemoved: null })
    m.withCred.mockResolvedValue(null)
    expect(await disableRelay('acme', 'c1')).toEqual({ revoked: 2, bindingsRemoved: null })
  })
})

describe('validRetentionDays', () => {
  it.each([[1, true], [365, true], [90, true], [0, false], [366, false], [1.5, false], ['30', false]])('%s → %s', (v, ok) => expect(validRetentionDays(v)).toBe(ok))
})

describe('removeBindingsOfLeavingCluster', () => {
  it('deletes the relay bindings of a cluster leaving ProxCenter, and leaves nothing when it could', async () => {
    expect(await removeBindingsOfLeavingCluster('acme', 'c1')).toBeNull()
    expect(m.forget).toHaveBeenCalledWith('c1')
    expect(m.remove).toHaveBeenCalled()
  })

  it('says what is left, with the command that deletes it, when the cluster could not be told', async () => {
    m.remove.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await removeBindingsOfLeavingCluster('acme', 'c1')).toEqual({
      items: ['relay_bindings'], commands: [],
      clusterCommands: ['kubectl delete clusterrolebinding,rolebinding --all-namespaces -l proxcenter.io/kubectl-relay=true'],
    })
  })

  it('does nothing for a cluster already gone', async () => {
    m.withCred.mockResolvedValue(null)
    expect(await removeBindingsOfLeavingCluster('acme', 'c1')).toBeNull()
    expect(m.remove).not.toHaveBeenCalled()
  })

  it('keeps the bindings another registration of the same cluster still uses', async () => {
    m.others.mockResolvedValue(1)
    expect(await removeBindingsOfLeavingCluster('acme', 'c1')).toBeNull()
    expect(m.others).toHaveBeenCalledWith({ where: { id: { not: 'c1' }, relayEnabled: true, OR: [{ clusterUid: 'uid-1' }, { apiServerUrl: 'https://k:6443' }] } })
    expect(m.remove).not.toHaveBeenCalled()
    // Without a UID, the API server tells the same cluster.
    m.me.mockResolvedValue({ clusterUid: null, apiServerUrl: 'https://k:6443' })
    await removeBindingsOfLeavingCluster('acme', 'c1')
    expect(m.others).toHaveBeenLastCalledWith({ where: { id: { not: 'c1' }, relayEnabled: true, OR: [{ apiServerUrl: 'https://k:6443' }] } })
    expect(await disableRelay('acme', 'c1')).toEqual({ revoked: 2, bindingsRemoved: 0 })
    expect(m.remove).not.toHaveBeenCalled()
  })
})
