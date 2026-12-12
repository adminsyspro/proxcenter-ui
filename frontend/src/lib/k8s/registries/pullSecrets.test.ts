import { describe, it, expect, vi, beforeEach } from 'vitest'

const listClustersMock = vi.fn()
const getWithCredMock = vi.fn()
const listSecretsMock = vi.fn()

vi.mock('../repository', () => ({
  listClusters: (...a: any[]) => listClustersMock(...a),
  getClusterWithCredential: (...a: any[]) => getWithCredMock(...a),
}))
vi.mock('../orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('../server/registryOps', () => ({ listManagedPullSecrets: (...a: any[]) => listSecretsMock(...a) }))

import { belongsTo, holdsCurrentCredentials, pullSecretsOfRegistry } from './pullSecrets'
import { dockerConfigJson } from './pullSecret'
import type { RegistryConn } from './types'

const conn: RegistryConn = { kind: 'generic', apiUrl: 'https://h.lab', registryHost: 'h.lab', username: 'robot', secret: 's3cret' }

describe('holdsCurrentCredentials', () => {
  it('matches the user and secret ProxCenter writes for the host', () => {
    expect(holdsCurrentCredentials(dockerConfigJson('h.lab', 'robot', 's3cret'), conn)).toBe(true)
    expect(holdsCurrentCredentials(dockerConfigJson('h.lab', 'robot', 'old'), conn)).toBe(false)
    expect(holdsCurrentCredentials(dockerConfigJson('h.lab', 'someone', 's3cret'), conn)).toBe(false)
    expect(holdsCurrentCredentials(dockerConfigJson('other.lab', 'robot', 's3cret'), conn)).toBe(false)
  })
  it('reads an entry holding only `auth`, and the Docker Hub key', () => {
    const auth = Buffer.from('robot:s3cret').toString('base64')
    expect(holdsCurrentCredentials(JSON.stringify({ auths: { 'h.lab': { auth } } }), conn)).toBe(true)
    expect(holdsCurrentCredentials(dockerConfigJson('docker.io', 'robot', 's3cret'), { ...conn, registryHost: 'docker.io' })).toBe(true)
  })
  it('false on unreadable content or a registry without credentials', () => {
    expect(holdsCurrentCredentials('not json', conn)).toBe(false)
    expect(holdsCurrentCredentials(dockerConfigJson('h.lab', 'robot', 's3cret'), { ...conn, secret: null })).toBe(false)
  })
})

describe('belongsTo', () => {
  it('by registry id when the secret carries one, else by name', () => {
    const reg = { id: 'g1', name: 'lab' }
    expect(belongsTo({ registryId: 'g1', registryName: 'renamed' }, reg)).toBe(true)
    expect(belongsTo({ registryId: 'g2', registryName: 'lab' }, reg)).toBe(false)
    expect(belongsTo({ registryId: null, registryName: 'lab' }, reg)).toBe(true)
    expect(belongsTo({ registryId: null, registryName: 'other' }, reg)).toBe(false)
  })
})

describe('pullSecretsOfRegistry', () => {
  beforeEach(() => {
    listClustersMock.mockReset().mockResolvedValue([{ id: 'c2', name: 'zeta' }, { id: 'c1', name: 'alpha' }, { id: 'c3', name: 'gone' }])
    getWithCredMock.mockReset().mockImplementation(async (_t: string, id: string) => (id === 'c3' ? null : { row: { credentialVersion: 1 }, credential: {} }))
    listSecretsMock.mockReset().mockImplementation(async (input: { clusterId: string }) => {
      if (input.clusterId === 'c2') return { ok: false, errorCode: 'unreachable' }
      return { ok: true, value: { truncated: true, secrets: [
        { namespace: 'shop', name: 'lab-pull', registryId: 'g1', registryName: 'lab', createdAt: null, serviceAccounts: ['default'], dockerConfigJson: dockerConfigJson('h.lab', 'robot', 'old') },
        { namespace: 'apps', name: 'lab-pull', registryId: null, registryName: 'lab', createdAt: null, serviceAccounts: [], dockerConfigJson: dockerConfigJson('h.lab', 'robot', 's3cret') },
        { namespace: 'apps', name: 'gh-pull', registryId: 'g9', registryName: 'gh', createdAt: null, serviceAccounts: [], dockerConfigJson: '{}' },
      ] } }
    })
  })

  it('reads only the clusters it is allowed: none of the others is even asked', async () => {
    const r = await pullSecretsOfRegistry('t1', { id: 'g1', name: 'lab' }, conn, id => id === 'c1')
    expect(r.clusters.map(c => c.clusterId)).toEqual(['c1'])
    expect(listSecretsMock.mock.calls.map(c => c[0].clusterId)).toEqual(['c1'])
    expect(r.items.every(i => i.clusterId === 'c1')).toBe(true)
  })

  it('keeps the registry secrets with a verdict and no content, sorted, and reports each cluster', async () => {
    const r = await pullSecretsOfRegistry('t1', { id: 'g1', name: 'lab' }, conn)
    expect(r.items).toEqual([
      { clusterId: 'c1', clusterName: 'alpha', namespace: 'apps', name: 'lab-pull', serviceAccounts: [], createdAt: null, current: true },
      { clusterId: 'c1', clusterName: 'alpha', namespace: 'shop', name: 'lab-pull', serviceAccounts: ['default'], createdAt: null, current: false },
    ])
    expect(JSON.stringify(r)).not.toContain('auths')
    expect(r.clusters).toEqual([
      { clusterId: 'c2', clusterName: 'zeta', ok: false, truncated: false, error: 'unreachable' },
      { clusterId: 'c1', clusterName: 'alpha', ok: true, truncated: true },
      { clusterId: 'c3', clusterName: 'gone', ok: false, truncated: false, error: 'not_found' },
    ])
  })
})
