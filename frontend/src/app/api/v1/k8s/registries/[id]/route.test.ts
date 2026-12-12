import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

/** A plain-HTTP URL prefix: the refusal under test. */
const CLEAR_TEXT = ['http', '//'].join(':')

const accessMock = vi.fn()
const updateMock = vi.fn()
const deleteMock = vi.fn()
const recordMock = vi.fn()
const checkMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/registries/routeAccess', () => ({ requireRegistry: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/registries/repository', () => ({
  updateRegistry: (...a: any[]) => updateMock(...a),
  deleteRegistry: (...a: any[]) => deleteMock(...a),
  recordCheck: (...a: any[]) => recordMock(...a),
  connOf: (row: any) => ({ kind: row.kind, apiUrl: row.apiUrl, registryHost: row.registryHost, namespace: row.namespace, username: row.username, secret: row.secretEnc ? 'stored' : null, caDataPem: row.caDataPem }),
  isUniqueViolation: (e: any) => e?.code === 'P2002',
}))
vi.mock('@/lib/k8s/registries/check', () => ({ checkRegistry: (...a: any[]) => checkMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const row = { id: 'g1', name: 'harbor', kind: 'harbor', apiUrl: 'https://h.lab', registryHost: 'h.lab', username: 'robot', secretEnc: 'enc', caDataPem: 'STORED-CA' }
const params = { id: 'g1' }

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', row })
  updateMock.mockReset().mockResolvedValue({})
  deleteMock.mockReset().mockResolvedValue(undefined)
  recordMock.mockReset().mockResolvedValue({ id: 'g1', lastCheckOk: true })
  checkMock.mockReset().mockResolvedValue({ ok: true, error: null })
})

const route = () => import('./route')

describe('PATCH registry', () => {
  it('keeps the stored secret when none is sent for the same registry, and checks with it', async () => {
    const res = await callRoute((await route()).PATCH, { params, body: { name: 'harbor-lab', kind: 'harbor', apiUrl: 'https://h.lab', username: 'robot', keepCa: true } })
    expect(res.status).toBe(200)
    expect(accessMock).toHaveBeenCalledWith('g1', 'k8s.manage')
    expect(updateMock.mock.calls[0][2].secret).toBeUndefined()
    expect(checkMock.mock.calls[0][0]).toMatchObject({ apiUrl: 'https://h.lab', registryHost: 'h.lab', secret: 'stored', caDataPem: 'STORED-CA' })
    expect(await readJson(res)).toEqual({ registry: { id: 'g1', lastCheckOk: true } })
  })
  it('asks for the secret again when the host, the kind or the TLS trust changes: the stored one would go to the new host', async () => {
    for (const body of [
      { name: 'harbor', kind: 'harbor', apiUrl: 'https://evil.example', keepCa: true },
      { name: 'harbor', kind: 'gitlab', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: 'group', keepCa: true },
      { name: 'harbor', kind: 'harbor', apiUrl: 'https://h.lab' },
      { name: 'harbor', kind: 'harbor', apiUrl: 'https://h.lab', keepCa: true, insecureSkipTlsVerify: true },
    ]) {
      const res = await callRoute((await route()).PATCH, { params, body })
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await readJson(res)).toEqual({ error: 'secret_required' })
    }
    expect(updateMock).not.toHaveBeenCalled()
    expect(checkMock).not.toHaveBeenCalled()
  })
  it('checks without the CA when it is cleared along with a new secret', async () => {
    await callRoute((await route()).PATCH, { params, body: { name: 'harbor', kind: 'harbor', apiUrl: 'https://h.lab', secret: 'new' } })
    expect(checkMock.mock.calls[0][0].caDataPem).toBeNull()
  })
  it('checks with the new secret when one is sent', async () => {
    await callRoute((await route()).PATCH, { params, body: { name: 'harbor', kind: 'harbor', apiUrl: 'https://h.lab', secret: 'new' } })
    expect(checkMock.mock.calls[0][0].secret).toBe('new')
  })
  it('404 for another tenant, 400 on a bad field, 409 on a name taken', async () => {
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 404 }) })
    expect((await callRoute((await route()).PATCH, { params, body: {} })).status).toBe(404)
    expect((await callRoute((await route()).PATCH, { params, body: { name: 'x', kind: 'harbor', apiUrl: `${CLEAR_TEXT}h` } })).status).toBe(400)
    updateMock.mockRejectedValueOnce({ code: 'P2002' })
    expect((await callRoute((await route()).PATCH, { params, body: { name: 'x', kind: 'harbor', apiUrl: 'https://h.lab', keepCa: true } })).status).toBe(409)
  })
})

describe('DELETE registry', () => {
  it('removes the tenant registry under k8s.manage', async () => {
    const res = await callRoute((await route()).DELETE, { params })
    expect(res.status).toBe(200)
    expect(deleteMock).toHaveBeenCalledWith('t1', 'g1')
  })
})
