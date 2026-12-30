/**
 * POST /api/internal/console-sessions/check (roadmap#298): ws-proxy asks, per
 * grant, whether the open consoles may stay open. APP_SECRET only, a bounded
 * list, one audit row per console closed for its rights.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  caller: vi.fn(),
  check: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('@/lib/internal-auth', () => ({ requireInternalCaller: (...a: unknown[]) => m.caller(...a) }))
vi.mock('@/lib/console/rightsCheck', async (orig) => ({
  ...(await orig<typeof import('@/lib/console/rightsCheck')>()),
  checkConsoleGrants: (...a: unknown[]) => m.check(...a),
  auditRevokedConsole: (...a: unknown[]) => m.audit(...a),
}))

const grant = (id: string) => ({ id, userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'node', connectionId: 'c1', node: 'pve1' }, openedAt: 1 })
const post = async (body: any) => callRoute((await import('./route')).POST, { body })

beforeEach(() => {
  vi.clearAllMocks()
  m.caller.mockReturnValue(null)
  m.audit.mockResolvedValue(undefined)
})

describe('POST /api/internal/console-sessions/check', () => {
  it('answers a verdict per grant', async () => {
    m.check.mockResolvedValue(new Map([
      ['a', { verdict: 'allowed' }],
      ['b', { verdict: 'refused', cause: 'permission_removed' }],
      ['c', { verdict: 'unknown' }],
    ]))
    const res = await post({ grants: [grant('a'), grant('b'), grant('c')] })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({
      results: { a: { verdict: 'allowed' }, b: { verdict: 'refused', cause: 'permission_removed' }, c: { verdict: 'unknown' } },
    })
  })

  it('audits each refused console once, under its grant, and nothing else', async () => {
    m.check.mockResolvedValue(new Map([['a', { verdict: 'allowed' }], ['b', { verdict: 'refused', cause: 'account_disabled' }]]))
    await post({ grants: [grant('a'), grant('b')] })
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ id: 'b', userId: 'u1' }), 'account_disabled')
  })

  it('still answers when an audit write fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.check.mockResolvedValue(new Map([['b', { verdict: 'refused', cause: 'session_ended' }]]))
    m.audit.mockRejectedValue(new Error('db'))
    const res = await post({ grants: [grant('b')] })
    expect(res.status).toBe(200)
    error.mockRestore()
  })

  it('refuses a body without a list, and a list over 200', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ grants: 'x' })).status).toBe(400)
    expect((await post({ grants: Array.from({ length: 201 }, (_, i) => grant(`g${i}`)) })).status).toBe(413)
    expect(m.check).not.toHaveBeenCalled()
  })

  it('refuses a caller without the secret before reading anything', async () => {
    m.caller.mockReturnValueOnce(new Response('no', { status: 403 }))
    expect((await post({ grants: [grant('a')] })).status).toBe(403)
    expect(m.check).not.toHaveBeenCalled()
  })
})
