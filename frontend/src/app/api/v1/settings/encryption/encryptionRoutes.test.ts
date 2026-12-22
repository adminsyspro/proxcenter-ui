import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ guard: vi.fn(), status: vi.fn(), rotate: vi.fn() }))
vi.mock('@/lib/tls/guard', () => ({ requireTlsAdmin: m.guard }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, handler: unknown) => handler }))
vi.mock('@/lib/crypto/keyring/rotate', async () => {
  class RotationInProgressError extends Error {}
  return { keyringStatus: m.status, rotateDek: m.rotate, RotationInProgressError }
})

const { GET } = await import('./route')
const { POST } = await import('./rotate/route')
const { RotationInProgressError } = await import('@/lib/crypto/keyring/rotate')

const post = () => POST()

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.guard.mockResolvedValue({ denied: null, userId: 'admin-1', userEmail: 'admin@test.local' })
})

describe('GET /api/v1/settings/encryption', () => {
  it('returns the keyring status to a super admin of the provider tenant', async () => {
    m.status.mockResolvedValue({ activeKid: 'aaaaaaaa' })
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { activeKid: 'aaaaaaaa' } })
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await GET()).status).toBe(403)
    expect(m.status).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/settings/encryption/rotate', () => {
  it('starts a rotation in the name of the caller', async () => {
    m.rotate.mockResolvedValue({ kid: 'bbbbbbbb' })
    const res = await post()
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ data: { kid: 'bbbbbbbb' } })
    expect(m.rotate).toHaveBeenCalledWith({ userId: 'admin-1', userEmail: 'admin@test.local' })
  })

  it('answers 409 while a rotation waits', async () => {
    m.rotate.mockRejectedValue(new RotationInProgressError())
    const res = await post()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'rotation_in_progress' })
  })

  it('writes an unexpected failure to the server log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.rotate.mockRejectedValue(new Error('vault answered 503'))
    await expect(post()).rejects.toThrow('503')
    expect(log).toHaveBeenCalledWith('[encryption] the data key could not rotate:', 'vault answered 503')
    log.mockRestore()
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await post()).status).toBe(403)
    expect(m.rotate).not.toHaveBeenCalled()
  })
})
