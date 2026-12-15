import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const callerMock = vi.fn()
const takeMock = vi.fn()
const endMock = vi.fn()
const auditMock = vi.fn()
vi.mock('@/lib/internal-auth', () => ({ requireInternalCaller: (...a: any[]) => callerMock(...a) }))
vi.mock('@/lib/k8s/podAccess/sessions', () => ({ takeExecConnection: (...a: any[]) => takeMock(...a), endSession: (...a: any[]) => endMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))

beforeEach(() => {
  callerMock.mockReset().mockReturnValue(null)
  takeMock.mockReset()
  endMock.mockReset()
  auditMock.mockReset()
})

describe('internal k8s-exec consume', () => {
  it('hands the connection to ws-proxy, once', async () => {
    const { POST } = await import('./consume/route')
    takeMock.mockReturnValueOnce({ path: '/x' })
    const res = await callRoute(POST, { body: { sessionId: 's1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ path: '/x' })
    expect(takeMock).toHaveBeenCalledWith('s1')
    expect((await callRoute(POST, { body: { sessionId: 's1' } })).status).toBe(404)
    expect((await callRoute(POST, { body: {} })).status).toBe(400)
  })
  it('refuses a caller without the secret', async () => {
    const { POST } = await import('./consume/route')
    callerMock.mockReturnValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(POST, { body: { sessionId: 's1' } })).status).toBe(403)
    expect(takeMock).not.toHaveBeenCalled()
  })
})

describe('internal k8s-exec closed', () => {
  const session = { tenantId: 't1', userId: 'u1', userEmail: 'a@b.c', clusterId: 'c1', clusterName: 'lab', target: { namespace: 'web', pod: 'shop', container: 'app' }, shell: 'sh', openedAt: Date.now() - 65_000 }
  it('writes the closing row under the opener', async () => {
    const { POST } = await import('./closed/route')
    endMock.mockReturnValueOnce(session)
    const res = await callRoute(POST, { body: { auditKey: 'k1', bytesIn: 12, bytesOut: 345.6, reason: 'idle' } })
    expect(res.status).toBe(200)
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      action: 'console.close', status: 'success', tenantId: 't1', userId: 'u1', userEmail: 'a@b.c', resourceId: 'c1/web/shop',
      details: { bytesIn: 12, bytesOut: 346, reason: 'idle', durationSeconds: 65 },
    })
  })
  it('a refused session closes as a failure; bad numbers and reasons are normalised', async () => {
    const { POST } = await import('./closed/route')
    endMock.mockReturnValueOnce({ ...session, userId: undefined, userEmail: undefined })
    await callRoute(POST, { body: { auditKey: 'k1', bytesIn: -1, bytesOut: 'x', reason: 'refused' } })
    expect(auditMock.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { bytesIn: 0, bytesOut: 0, reason: 'refused' } })
    expect(auditMock.mock.calls[0][0].userId).toBeUndefined()
    endMock.mockReturnValueOnce(session)
    await callRoute(POST, { body: { auditKey: 'k1', reason: 'whatever' } })
    expect(auditMock.mock.calls[1][0].details.reason).toBe('error')
  })
  it('a terminal closed for withdrawn rights keeps its cause (roadmap#298), an unknown cause is dropped', async () => {
    const { POST } = await import('./closed/route')
    endMock.mockReturnValueOnce(session)
    await callRoute(POST, { body: { auditKey: 'k1', reason: 'revoked', cause: 'namespace_out_of_scope' } })
    expect(auditMock.mock.calls[0][0]).toMatchObject({ status: 'success', details: { reason: 'revoked', cause: 'namespace_out_of_scope' } })
    endMock.mockReturnValueOnce(session)
    await callRoute(POST, { body: { auditKey: 'k1', reason: 'revoked', cause: '<script>' } })
    expect(auditMock.mock.calls[1][0].details.cause).toBeUndefined()
    endMock.mockReturnValueOnce(session)
    await callRoute(POST, { body: { auditKey: 'k1', reason: 'idle', cause: 'permission_removed' } })
    expect(auditMock.mock.calls[2][0].details.cause).toBeUndefined()
  })
  it('404 on an unknown session, 403 without the secret', async () => {
    const { POST } = await import('./closed/route')
    endMock.mockReturnValueOnce(null)
    expect((await callRoute(POST, { body: { auditKey: 'nope' } })).status).toBe(404)
    expect((await callRoute(POST, { body: { auditKey: 5 } })).status).toBe(404)
    callerMock.mockReturnValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(POST, { body: { auditKey: 'k1' } })).status).toBe(403)
    expect(auditMock).not.toHaveBeenCalled()
  })
})
