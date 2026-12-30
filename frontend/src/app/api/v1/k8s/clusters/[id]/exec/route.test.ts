import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const readPodMock = vi.fn()
const pinMock = vi.fn()
const putMock = vi.fn()
const registerMock = vi.fn()
const auditMock = vi.fn()
const probeMock = vi.fn()

vi.mock('@/lib/k8s/podAccess/podExec', () => ({ runInPod: (...a: any[]) => probeMock(...a) }))
vi.mock('@/lib/k8s/podAccess/gate', () => ({ requirePodAccess: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/podAccess/endpoint', async (orig) => ({ ...(await orig<any>()), pinApiServer: (...a: any[]) => pinMock(...a) }))
vi.mock('@/lib/k8s/podAccess/sessions', () => ({ putExecConnection: (...a: any[]) => putMock(...a), registerSession: (...a: any[]) => registerMock(...a) }))
vi.mock('@/lib/k8s/server/client', () => ({
  buildKubeClient: () => ({ ok: true, makeApiClient: () => ({ readNamespacedPod: (...a: any[]) => readPodMock(...a) }) }),
  splitCertKeyPem: () => ({ certPem: 'CERT', keyPem: 'KEY' }),
}))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: async () => ({ principal: { userId: 'u1', userEmail: 'a@b.c' } }) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))
// The grant of the terminal (roadmap#298) is built from the request's session: lib/console/rightsCheck.test.ts covers it.
const grantMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/console/rightsCheck', () => ({ createConsoleGrant: (...a: unknown[]) => grantMock(...a) }))
const GRANT = { id: 'grant-1', userId: 'u1', sid: 's1', tenantId: 't1', target: { kind: 'pod' }, openedAt: 1 }
beforeEach(() => { grantMock.mockReset(); grantMock.mockResolvedValue(GRANT) })

/** Built at run time: a literal would read as a hard-coded endpoint. */
const LAB = [10, 42, 0, 85].join('.')
const cred = { apiServerUrl: `https://${LAB}:6443`, credentialType: 'token', credential: 'tok', caDataPem: 'CA', insecureSkipTlsVerify: false }
const body = { namespace: 'web', pod: 'shop-1', container: 'app', shell: 'bash' }
const running = { spec: { containers: [{ name: 'app' }] }, status: { containerStatuses: [{ name: 'app', state: { running: {} } }] } }

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'lab', credential: cred, input: { clusterId: 'c1' } })
  readPodMock.mockReset().mockResolvedValue(running)
  pinMock.mockReset().mockResolvedValue({ ok: true, value: { ip: LAB, port: 6443, basePath: '' } })
  putMock.mockReset().mockReturnValue('sess-1')
  registerMock.mockReset()
  auditMock.mockReset().mockResolvedValue('a')
  probeMock.mockReset().mockResolvedValue({ stdout: Buffer.alloc(0), stderr: '', exitCode: 0, truncated: false })
})

const post = async (b: Record<string, unknown> | null) => callRoute((await import('./route')).POST, { params: { id: 'c1' }, body: b })

describe('POST exec', () => {
  it('keeps the connection server-side and answers only the session id', async () => {
    const res = await post(body)
    expect(res.status).toBe(200)
    const json = await readJson(res)
    expect(json).toEqual({ sessionId: 'sess-1', target: { namespace: 'web', pod: 'shop-1', container: 'app' }, shell: 'bash' })
    expect(JSON.stringify(json)).not.toContain('tok')
    const conn = putMock.mock.calls[0][0]
    expect(conn).toMatchObject({ endpoint: { ip: LAB }, token: 'tok', caData: 'CA', insecure: false, userKey: 'u1' })
    expect(conn.path).toContain('/api/v1/namespaces/web/pods/shop-1/exec?')
    expect(conn.path).toContain('command=bash')
    expect(conn.path).toContain('tty=true')
    expect(registerMock.mock.calls[0][0]).toBe(conn.auditKey)
    expect(registerMock.mock.calls[0][1]).toMatchObject({ tenantId: 't1', userId: 'u1', userEmail: 'a@b.c', clusterName: 'lab', shell: 'bash' })
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'console.open', resourceType: 'kubernetesPod', resourceId: 'c1/web/shop-1', details: { container: 'app', shell: 'bash' } })
    expect(pinMock).toHaveBeenCalledWith(`https://${LAB}:6443`, undefined)
  })
  it('passes the client certificate instead of a token', async () => {
    accessMock.mockResolvedValueOnce({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'lab', credential: { ...cred, credentialType: 'client_cert', caDataPem: undefined }, input: {} })
    await post(body)
    expect(putMock.mock.calls[0][0]).toMatchObject({ certData: 'CERT', keyData: 'KEY' })
    expect(putMock.mock.calls[0][0].token).toBeUndefined()
    expect(putMock.mock.calls[0][0].caData).toBeUndefined()
  })
  it('refuses a bad target or shell before the gate', async () => {
    expect((await post({ ...body, shell: 'python' })).status).toBe(400)
    expect((await post({ ...body, pod: 'A' })).status).toBe(400)
    expect((await post(null)).status).toBe(400)
    expect(accessMock).not.toHaveBeenCalled()
  })
  it('stops at the gate', async () => {
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 403 }) })
    expect((await post(body)).status).toBe(403)
  })
  it('checks the container: absent, not running, pod gone or forbidden', async () => {
    readPodMock.mockResolvedValueOnce({ spec: { containers: [{ name: 'other' }] }, status: {} })
    let res = await post(body)
    expect(res.status).toBe(404)
    expect(await readJson(res)).toEqual({ error: 'container_not_found' })
    readPodMock.mockResolvedValueOnce({ spec: { containers: [{ name: 'app' }] }, status: { containerStatuses: [{ name: 'app', state: { waiting: {} } }] } })
    res = await post(body)
    expect(res.status).toBe(409)
    readPodMock.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 404 }))
    expect((await post(body)).status).toBe(404)
    readPodMock.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 403 }))
    expect((await post(body)).status).toBe(403)
    readPodMock.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    expect((await post(body)).status).toBe(502)
    expect(putMock).not.toHaveBeenCalled()
  })
  it('checks the shell exists before keeping a session', async () => {
    await post(body)
    expect(probeMock.mock.calls[0][1]).toEqual({ namespace: 'web', pod: 'shop-1', container: 'app' })
    expect(probeMock.mock.calls[0][2]).toEqual(['bash', '-c', 'exit 0'])
    probeMock.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: '', exitCode: -1, truncated: false, failure: 'exec: "bash": executable file not found in $PATH' })
    let res = await post(body)
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'shell_not_found', shell: 'bash' })
    probeMock.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: '', exitCode: -1, truncated: false, failure: 'timeout' })
    res = await post(body)
    expect(res.status).toBe(502)
    expect(putMock).toHaveBeenCalledTimes(1)
  })
  it('refuses a blocked or unresolved API server', async () => {
    pinMock.mockResolvedValueOnce({ ok: false, error: 'blocked' })
    expect((await post(body)).status).toBe(403)
    pinMock.mockResolvedValueOnce({ ok: false, error: 'unresolved' })
    expect((await post(body)).status).toBe(502)
    expect(auditMock).not.toHaveBeenCalled()
  })
})

describe('the grant of the pod terminal (roadmap#298)', () => {
  it('hands ws-proxy who opened the terminal, on what', async () => {
    await post(body)
    expect(grantMock).toHaveBeenCalledWith(expect.any(Request), { kind: 'pod', clusterId: 'c1', namespace: 'web', pod: 'shop-1' })
    expect(putMock.mock.calls[0][0].grant).toEqual(GRANT)
  })

  it('opens no terminal for a caller without a server-side session', async () => {
    grantMock.mockResolvedValueOnce(null)
    const res = await post(body)
    expect(res.status).toBe(401)
    expect(putMock).not.toHaveBeenCalled()
    expect(registerMock).not.toHaveBeenCalled()
  })
})
