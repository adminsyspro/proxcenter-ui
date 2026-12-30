import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const snapshotMock = vi.fn()
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: (...a: any[]) => gateMock(...a) }))
vi.mock('@/lib/k8s/server/access', () => ({ getAccessSnapshot: (...a: any[]) => snapshotMock(...a) }))

import { GET } from './route'

const okGate = { ok: true, tenantId: 't1', cluster: { id: 'c1', credentialVersion: 3 }, credential: { apiServerUrl: 'https://k', credentialType: 'token', credential: 't', insecureSkipTlsVerify: false, contextName: 'c' } }
const SNAPSHOT = {
  clusterRoles: [{ metadata: { name: 'view' }, rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }] }],
  clusterRoleBindings: [{ metadata: { name: 'ro' }, roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'Group', name: 'devs' }] }],
  roles: [], roleBindings: [], serviceAccounts: [{ metadata: { name: 'a', namespace: 'ci' } }],
  truncated: [], refused: ['roles'], failed: [],
}

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue(okGate)
  snapshotMock.mockReset().mockResolvedValue(SNAPSHOT)
})

describe('GET /api/v1/k8s/clusters/[id]/access', () => {
  it('passes the gate refusal on', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(403)
    expect(snapshotMock).not.toHaveBeenCalled()
  })

  it('lists the subjects with what could not be read', async () => {
    const res = await callRoute(GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    const body = (await readJson(res)) as { subjects: { key: string }[]; refused: string[] }
    expect(body.subjects.map((s: any) => s.key).sort()).toEqual(['group:devs', 'sa:ci/a'])
    expect(body.refused).toEqual(['roles'])
    expect(snapshotMock.mock.calls[0][0]).toMatchObject({ clusterId: 'c1', credentialVersion: 3, server: 'https://k' })
  })

  it('gives the rights of one subject', async () => {
    const body = (await readJson(await callRoute(GET, { params: { id: 'c1' }, searchParams: { subject: 'group:devs' } }))) as { subject: { key: string }; grants: { scope: unknown }[] }
    expect(body.subject.key).toBe('group:devs')
    expect(body.grants).toHaveLength(1)
    expect(body.grants[0].scope).toEqual({ cluster: true })
  })

  it('refuses a subject key it cannot read', async () => {
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { subject: 'foo' } })).status).toBe(400)
  })

  it('answers 502 when the cluster cannot be read', async () => {
    snapshotMock.mockResolvedValue({ errorCode: 'unreachable' })
    const res = await callRoute(GET, { params: { id: 'c1' } })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'unreachable' })
  })

  it('asks for a fresh read on refresh=1', async () => {
    await callRoute(GET, { params: { id: 'c1' }, searchParams: { refresh: '1' } })
    expect(snapshotMock.mock.calls[0][2]).toBe(true)
    await callRoute(GET, { params: { id: 'c1' } })
    expect(snapshotMock.mock.calls[1][2]).toBe(false)
  })
})

