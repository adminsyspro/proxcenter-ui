import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const listMock = vi.fn()
const historyMock = vi.fn()
const revisionMock = vi.fn()
const numbersMock = vi.fn()
const rollbackMock = vi.fn()
const uninstallMock = vi.fn()
const operationMock = vi.fn()
const auditMock = vi.fn()
const deleteSourceMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
const scopeMock = vi.fn()
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: any[]) => scopeMock(...a),
  namespaceInScope: (s: any, ns: string) => s.all || s.namespaces.has(ns),
}))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/helm', () => ({
  listHelmReleases: (...a: any[]) => listMock(...a),
  getHelmHistory: (...a: any[]) => historyMock(...a),
  getHelmRevision: (...a: any[]) => revisionMock(...a),
  getHelmRevisionNumbers: (...a: any[]) => numbersMock(...a),
}))
vi.mock('@/lib/k8s/helm/actions', () => ({
  startHelmRollback: (...a: any[]) => rollbackMock(...a),
  startHelmUninstall: (...a: any[]) => uninstallMock(...a),
  getHelmOperation: (...a: any[]) => operationMock(...a),
}))
vi.mock('@/lib/k8s/helm/sourceRepo', () => ({ deleteReleaseSource: (...a: any[]) => deleteSourceMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))
const principalMock = vi.fn()
const actAsMock = vi.fn()
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principalMock() }))
vi.mock('@/lib/k8s/relay/actAs', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/relay/actAs')>()),
  actAsUser: (...a: any[]) => actAsMock(...a),
}))

const cred = { apiServerUrl: 'https://k:6443', credential: 'tok' }
const OP_ID = '11111111-2222-3333-4444-555555555555'
const op = { id: OP_ID, kind: 'rollback', clusterId: 'c1', namespace: 'web', release: 'shop', status: 'running' }

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  // By default the namespace guard says what the cluster check says.
  scopeMock.mockReset().mockImplementation(async (p: unknown) => {
    const denied = await permMock(p)
    return denied ? { response: denied } : { scope: { all: true } }
  })
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: cred })
  listMock.mockReset().mockResolvedValue({ ok: true, value: { releases: [{ name: 'shop' }], truncated: false } })
  historyMock.mockReset().mockResolvedValue({ ok: true, value: { revisions: [{ revision: 2 }] } })
  revisionMock.mockReset().mockResolvedValue({ ok: true, value: { revision: 2, values: '' } })
  numbersMock.mockReset().mockResolvedValue({ ok: true, value: [3, 2, 1] })
  rollbackMock.mockReset().mockResolvedValue({ ok: true, value: op })
  uninstallMock.mockReset().mockResolvedValue({ ok: true, value: { ...op, kind: 'uninstall' } })
  operationMock.mockReset().mockResolvedValue({ ok: true, value: op })
  auditMock.mockReset().mockResolvedValue('a1')
  deleteSourceMock.mockReset().mockResolvedValue(undefined)
})

const target = { id: 'c1', namespace: 'web', name: 'shop' }

describe('GET helm releases, history, revision', () => {
  it('lists the releases with k8s.view on the tenant cluster', async () => {
    const res = await callRoute((await import('./releases/route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ releases: [{ name: 'shop' }], truncated: false })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(getWithCredMock).toHaveBeenCalledWith('t1', 'c1')
    expect(listMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 })
  })
  it('maps a cluster failure to its status', async () => {
    const { GET } = await import('./releases/route')
    listMock.mockResolvedValueOnce({ ok: false, errorCode: 'forbidden' })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(403)
    listMock.mockResolvedValueOnce({ ok: false, errorCode: 'unreachable' })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(502)
    listMock.mockResolvedValueOnce({ ok: false })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(502)
  })
  it('stops at the permission, the tenant and the cluster', async () => {
    const { GET } = await import('./releases/route')
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(403)
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 400 }) })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(400)
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(404)
    expect(listMock).not.toHaveBeenCalled()
  })
  it('serves the history and a revision, refusing bad names and revisions first', async () => {
    const history = (await import('./releases/[namespace]/[name]/route')).GET
    expect((await callRoute(history, { params: target })).status).toBe(200)
    expect(historyMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'web', 'shop')
    expect((await callRoute(history, { params: { ...target, name: 'Bad' } })).status).toBe(400)
    historyMock.mockResolvedValueOnce({ ok: true, value: { revisions: [{ revision: 2 }], fluxOwner: 'shop-hr' } })
    expect(await readJson(await callRoute(history, { params: target }))).toEqual({ revisions: [{ revision: 2 }], fluxOwner: 'shop-hr' })
    historyMock.mockResolvedValueOnce({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(history, { params: target })).status).toBe(404)

    const revision = (await import('./releases/[namespace]/[name]/revisions/[revision]/route')).GET
    const res = await callRoute(revision, { params: { ...target, revision: '2' } })
    expect(res.status).toBe(200)
    expect(revisionMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'web', 'shop', 2)
    for (const bad of ['0', 'x', '1.5', '1234567']) expect((await callRoute(revision, { params: { ...target, revision: bad } })).status).toBe(400)
    expect((await callRoute(revision, { params: { ...target, namespace: 'a_b', revision: '2' } })).status).toBe(400)
    revisionMock.mockResolvedValueOnce({ ok: false, errorCode: 'auth_failed' })
    expect((await callRoute(revision, { params: { ...target, revision: '2' } })).status).toBe(502)
  })
})

describe('POST rollback and uninstall', () => {
  it('starts the rollback with k8s.manage and audits it, 202 with the operation', async () => {
    const { POST } = await import('./releases/[namespace]/[name]/rollback/route')
    const res = await callRoute(POST, { params: target, body: { revision: 2 } })
    expect(res.status).toBe(202)
    expect(await readJson(res)).toEqual(op)
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(rollbackMock).toHaveBeenCalledWith('c1', cred, 'web', 'shop', 2, undefined)
    const row = auditMock.mock.calls[0][0]
    expect(row).toMatchObject({ action: 'update', resourceType: 'kubernetesHelmRelease', resourceId: 'c1/web/shop', status: 'success', details: { cluster: 'prod', operation: 'rollback', revision: 2, operationId: OP_ID } })
    expect(JSON.stringify(row)).not.toContain('tok')
  })
  it('refuses a bad revision or name before anything, relays the orchestrator refusal', async () => {
    const { POST } = await import('./releases/[namespace]/[name]/rollback/route')
    for (const body of [{}, { revision: 0 }, { revision: '2' }, { revision: 1.5 }]) expect((await callRoute(POST, { params: target, body })).status).toBe(400)
    expect((await callRoute(POST, { params: { ...target, name: '-x' }, body: { revision: 1 } })).status).toBe(400)
    expect(rollbackMock).not.toHaveBeenCalled()
    rollbackMock.mockResolvedValueOnce({ ok: false, status: 409, code: 'release_busy', error: 'busy' })
    const res = await callRoute(POST, { params: target, body: { revision: 1 } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'release_busy', message: 'busy' })
    expect(auditMock.mock.calls.at(-1)![0]).toMatchObject({ status: 'failure', details: { error: 'release_busy' } })
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(POST, { params: target, body: { revision: 1 } })).status).toBe(403)
  })
  it('starts the uninstall, keepHistory only when true', async () => {
    const { POST } = await import('./releases/[namespace]/[name]/uninstall/route')
    expect((await callRoute(POST, { params: target, body: { keepHistory: true } })).status).toBe(202)
    expect(uninstallMock).toHaveBeenLastCalledWith('c1', cred, 'web', 'shop', true, undefined)
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'delete', details: { operation: 'uninstall', keepHistory: true } })
    await callRoute(POST, { params: target, body: { keepHistory: 'yes' } })
    expect(uninstallMock).toHaveBeenLastCalledWith('c1', cred, 'web', 'shop', false, undefined)
    uninstallMock.mockResolvedValueOnce({ ok: false, status: 429, code: 'helm_busy', error: 'too many' })
    expect((await callRoute(POST, { params: target, body: {} })).status).toBe(429)
    expect((await callRoute(POST, { params: { ...target, namespace: 'Web' }, body: {} })).status).toBe(400)
  })
})

describe('uninstall forgets the chart source', () => {
  it('deletes the source once the uninstall is started, not when it is refused', async () => {
    const { POST } = await import('./releases/[namespace]/[name]/uninstall/route')
    expect((await callRoute(POST, { params: target, body: {} })).status).toBe(202)
    expect(deleteSourceMock).toHaveBeenCalledWith('t1', 'c1', 'web', 'shop')
    deleteSourceMock.mockClear()
    uninstallMock.mockResolvedValueOnce({ ok: false, status: 409, code: 'release_busy', error: 'busy' })
    expect((await callRoute(POST, { params: target, body: {} })).status).toBe(409)
    expect(deleteSourceMock).not.toHaveBeenCalled()
    // History kept: a rollback brings the release back, its source with it.
    expect((await callRoute(POST, { params: target, body: { keepHistory: true } })).status).toBe(202)
    expect(deleteSourceMock).not.toHaveBeenCalled()
  })
  it('a source that cannot be deleted does not turn the started uninstall into an error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    deleteSourceMock.mockRejectedValueOnce(new Error('db down'))
    const { POST } = await import('./releases/[namespace]/[name]/uninstall/route')
    expect((await callRoute(POST, { params: target, body: {} })).status).toBe(202)
    log.mockRestore()
  })
})

describe('the target is checked before the orchestrator is called', () => {
  it('404 on an unknown revision or release, the cluster code when it cannot be read', async () => {
    const rollback = (await import('./releases/[namespace]/[name]/rollback/route')).POST
    const uninstall = (await import('./releases/[namespace]/[name]/uninstall/route')).POST
    expect((await callRoute(rollback, { params: target, body: { revision: 9 } })).status).toBe(404)
    numbersMock.mockResolvedValueOnce({ ok: true, value: [] })
    expect((await callRoute(uninstall, { params: target, body: {} })).status).toBe(404)
    numbersMock.mockResolvedValueOnce({ ok: false, errorCode: 'forbidden' })
    expect((await callRoute(rollback, { params: target, body: { revision: 1 } })).status).toBe(403)
    numbersMock.mockResolvedValueOnce({ ok: false, errorCode: 'unreachable' })
    expect((await callRoute(uninstall, { params: target, body: {} })).status).toBe(502)
    expect(rollbackMock).not.toHaveBeenCalled()
    expect(uninstallMock).not.toHaveBeenCalled()
    expect(auditMock).not.toHaveBeenCalled()
    expect(numbersMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'web', 'shop')
  })
})

describe('GET operation', () => {
  it('serves an operation of this cluster only', async () => {
    const { GET } = await import('./operations/[opId]/route')
    const res = await callRoute(GET, { params: { id: 'c1', opId: OP_ID } })
    expect(res.status).toBe(200)
    expect(operationMock).toHaveBeenCalledWith(OP_ID)
    operationMock.mockResolvedValueOnce({ ok: true, value: { ...op, clusterId: 'c2' } })
    expect((await callRoute(GET, { params: { id: 'c1', opId: OP_ID } })).status).toBe(404)
    operationMock.mockResolvedValueOnce({ ok: false, status: 404, code: 'not_found', error: 'operation not found' })
    expect((await callRoute(GET, { params: { id: 'c1', opId: OP_ID } })).status).toBe(404)
    expect((await callRoute(GET, { params: { id: 'c1', opId: '../x' } })).status).toBe(404)
    expect(operationMock).toHaveBeenCalledTimes(3)
  })
})

describe('Helm for a project member', () => {
  const member = { all: false, namespaces: new Set(['web']), projects: [{ id: 'p1', name: 'team' }] }
  beforeEach(() => {
    permMock.mockResolvedValue(new Response('no', { status: 403 }))
    scopeMock.mockResolvedValue({ scope: member })
  })

  it('lists the releases of its namespaces only', async () => {
    listMock.mockResolvedValueOnce({ ok: true, value: { releases: [{ name: 'shop', namespace: 'web' }, { name: 'ingress', namespace: 'kube-system' }], truncated: false } })
    const res = await callRoute((await import('./releases/route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ releases: [{ name: 'shop', namespace: 'web' }], truncated: false })
    expect(scopeMock).toHaveBeenCalledWith('k8s.view', 'c1')
  })

  it('reads a release of its namespaces, never another', async () => {
    const { GET } = await import('./releases/[namespace]/[name]/route')
    expect((await callRoute(GET, { params: { id: 'c1', namespace: 'kube-system', name: 'ingress' } })).status).toBe(403)
  })

  const AS = { user: 'proxcenter:user:ann@example.com', groups: ['proxcenter:ns:web:edit'] }
  const rollback = async (namespace = 'web') => callRoute((await import('./releases/[namespace]/[name]/rollback/route')).POST, { params: { id: 'c1', namespace, name: 'shop' }, body: { revision: 2 } })
  beforeEach(() => {
    principalMock.mockReset().mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', userEmail: 'ann@example.com', tenantId: 't1' } })
    actAsMock.mockReset().mockResolvedValue({ ok: true, as: AS, grants: { cluster: null, namespaces: { web: 'edit' } } })
  })

  it('rolls back and uninstalls in its namespaces acting as itself, never with the cluster credential\'s rights', async () => {
    const res = await rollback()
    expect(res.status).toBe(202)
    expect(scopeMock).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(actAsMock).toHaveBeenCalledWith('t1', 'c1', { id: 'u1', email: 'ann@example.com' })
    expect(rollbackMock).toHaveBeenCalledWith('c1', cred, 'web', 'shop', 2, AS)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', details: expect.objectContaining({ actingAs: AS.user }) }))
    const un = await callRoute((await import('./releases/[namespace]/[name]/uninstall/route')).POST, { params: { id: 'c1', namespace: 'web', name: 'shop' }, body: {} })
    expect(un.status).toBe(202)
    expect(uninstallMock).toHaveBeenLastCalledWith('c1', cred, 'web', 'shop', false, AS)
  })

  it('never writes outside its projects\' namespaces', async () => {
    expect((await rollback('kube-system')).status).toBe(403)
    expect(actAsMock).not.toHaveBeenCalled()
    expect(rollbackMock).not.toHaveBeenCalled()
  })

  it('never writes while the cluster does not let users act as themselves, nor where its role reads only', async () => {
    actAsMock.mockResolvedValueOnce({ ok: false, status: 403, code: 'impersonation_off' })
    let res = await rollback()
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'impersonation_off' })
    actAsMock.mockResolvedValueOnce({ ok: true, as: AS, grants: { cluster: null, namespaces: { web: 'view' } } })
    res = await rollback()
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'member_read_only' })
    expect(rollbackMock).not.toHaveBeenCalled()
  })

  it('never acts as anyone for an API token', async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't1' } })
    expect((await rollback()).status).toBe(403)
    expect(actAsMock).not.toHaveBeenCalled()
  })

  it('follows the operations of its namespaces only', async () => {
    const { GET } = await import('./operations/[opId]/route')
    expect((await callRoute(GET, { params: { id: 'c1', opId: OP_ID } })).status).toBe(200)
    operationMock.mockResolvedValueOnce({ ok: true, value: { ...op, namespace: 'kube-system' } })
    expect((await callRoute(GET, { params: { id: 'c1', opId: OP_ID } })).status).toBe(404)
  })
})
