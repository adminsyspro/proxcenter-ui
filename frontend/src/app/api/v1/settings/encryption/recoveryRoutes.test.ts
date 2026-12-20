import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ guard: vi.fn(), create: vi.fn(), recover: vi.fn(), refresh: vi.fn() }))
vi.mock('@/lib/crypto/keyring/state', () => ({ requestRefresh: m.refresh }))
vi.mock('@/lib/tls/guard', () => ({ requireTlsAdmin: m.guard }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, handler: unknown) => handler }))
vi.mock('@/lib/crypto/keyring/recovery', async () => {
  class RecoveryKeyExistsError extends Error {}
  class InvalidRecoveryKeyError extends Error {}
  return { createRecoveryKey: m.create, recoverWithKey: m.recover, RecoveryKeyExistsError, InvalidRecoveryKeyError }
})

const { POST: create } = await import('./recovery-key/route')
const { POST: recover } = await import('./recover/route')
const { RecoveryKeyExistsError, InvalidRecoveryKeyError } = await import('@/lib/crypto/keyring/recovery')

const ACTOR = { userId: 'admin-1', userEmail: 'admin@test.local' }
const req = (body?: unknown) => new Request('http://x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }) as any

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.guard.mockResolvedValue({ denied: null, ...ACTOR })
  m.refresh.mockResolvedValue(undefined)
})

describe('POST /api/v1/settings/encryption/recovery-key', () => {
  it('returns the recovery key once, never cached', async () => {
    m.create.mockResolvedValue('ABCD-EFGH')
    const res = await create()
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ data: { recoveryKey: 'ABCD-EFGH' } })
    expect(m.create).toHaveBeenCalledWith(ACTOR)
  })

  it('answers 409 when one already exists', async () => {
    m.create.mockRejectedValue(new RecoveryKeyExistsError())
    expect((await create()).status).toBe(409)
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await create()).status).toBe(403)
    expect(m.create).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/settings/encryption/recover', () => {
  it('moves the keys with the recovery key', async () => {
    m.recover.mockResolvedValue(3)
    const res = await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { moved: 3 } })
    expect(m.recover).toHaveBeenCalledWith('ABCD-EFGH', ACTOR)
  })

  it('reloads the keys at once, so this process serves again without waiting for its next refresh', async () => {
    m.recover.mockResolvedValue(2)
    await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect(m.refresh).toHaveBeenCalledTimes(1)
  })

  it('still answers the moved count when the reload fails (the next refresh retries)', async () => {
    m.recover.mockResolvedValue(2)
    m.refresh.mockRejectedValue(new Error('kms down'))
    const res = await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect(res.status).toBe(200)
  })

  it('answers 400 for a missing or wrong recovery key', async () => {
    expect((await recover(req({}))).status).toBe(400)
    m.recover.mockRejectedValue(new InvalidRecoveryKeyError())
    const res = await recover(req({ recoveryKey: 'WRONG' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_recovery_key' })
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await recover(req({ recoveryKey: 'X' }))).status).toBe(403)
  })
})
