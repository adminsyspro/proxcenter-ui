import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AuthenticationV1Api, AuthorizationV1Api } from '@kubernetes/client-node'

const buildKubeClientMock = vi.fn()
vi.mock('./client', () => ({ buildKubeClient: (...a: any[]) => buildKubeClientMock(...a), invalidateClusterClients: () => {} }))

import { readNodeAccess } from './nodeAccess'

const input = { clusterId: '_validate', credentialVersion: 0, server: 'https://k:6443', cred: { type: 'token' as const, value: 't' } }

function client(allowed: Record<string, boolean | Error>, username?: string | Error) {
  const authz = {
    createSelfSubjectAccessReview: vi.fn(async ({ body }: any) => {
      const a = allowed[body.spec.resourceAttributes.verb]
      if (a instanceof Error) throw a
      return { status: { allowed: a } }
    }),
  }
  const authn = {
    createSelfSubjectReview: vi.fn(async () => {
      if (username instanceof Error) throw username
      return { status: { userInfo: { username } } }
    }),
  }
  return { ok: true, makeApiClient: (cls: any) => (cls === AuthorizationV1Api ? authz : cls === AuthenticationV1Api ? authn : {}), authz }
}

beforeEach(() => { buildKubeClientMock.mockReset() })

describe('readNodeAccess', () => {
  it('says the kubeconfig may list and get the nodes', async () => {
    buildKubeClientMock.mockReturnValue(client({ list: true, get: true }, 'system:serviceaccount:apps:ci'))
    expect(await readNodeAccess(input)).toEqual({ reachable: true, allowed: true, subject: { kind: 'ServiceAccount', name: 'ci', namespace: 'apps' } })
  })
  it('says it may not when either right is missing, with the identity to bind', async () => {
    const c = client({ list: false, get: true }, 'system:serviceaccount:apps:ci')
    buildKubeClientMock.mockReturnValue(c)
    expect(await readNodeAccess(input)).toEqual({ reachable: true, allowed: false, subject: { kind: 'ServiceAccount', name: 'ci', namespace: 'apps' } })
    expect(c.authz.createSelfSubjectAccessReview).toHaveBeenCalledWith({ body: expect.objectContaining({ spec: { resourceAttributes: { verb: 'list', resource: 'nodes' } } }) })
  })
  it('an older cluster without SelfSubjectReview gives no identity', async () => {
    buildKubeClientMock.mockReturnValue(client({ list: false, get: false }, new Error('404')))
    expect(await readNodeAccess(input)).toEqual({ reachable: true, allowed: false, subject: null })
  })
  it('a cluster that does not answer the review is unreachable', async () => {
    buildKubeClientMock.mockReturnValue(client({ list: new Error('ECONNREFUSED'), get: new Error('ECONNREFUSED') }, new Error('ECONNREFUSED')))
    expect(await readNodeAccess(input)).toEqual({ reachable: false, allowed: null, subject: null })
  })
  it('a client that cannot be built is unreachable', async () => {
    buildKubeClientMock.mockReturnValue({ ok: false })
    expect(await readNodeAccess(input)).toEqual({ reachable: false, allowed: null, subject: null })
  })
})
