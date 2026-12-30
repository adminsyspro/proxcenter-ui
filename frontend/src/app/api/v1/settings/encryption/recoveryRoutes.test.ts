import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ guard: vi.fn(), create: vi.fn(), recover: vi.fn(), refresh: vi.fn(), unavailable: vi.fn(() => false), vip: vi.fn((_host: string) => false) }))
vi.mock('@/lib/ha/vipRedirect', () => ({ vipRedirectApplies: m.vip }))
vi.mock('@/lib/crypto/keyring/state', () => ({ requestRefresh: m.refresh, keyringUnavailable: m.unavailable }))
vi.mock('@/lib/tls/guard', () => ({ requireTlsAdmin: m.guard }))
// The address as the audit resolves it (trusted proxies policy): here, the header as is.
vi.mock('@/lib/net/clientIp', () => ({ clientIpFromHeaders: async (h: Headers) => h.get('x-forwarded-for') }))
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
let ipSeq = 0
const req = (body?: unknown, ip = `10.0.0.${++ipSeq % 250}`) => new Request('http://x', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip }, body: body === undefined ? undefined : JSON.stringify(body) }) as any

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.guard.mockResolvedValue({ denied: null, ...ACTOR })
  m.refresh.mockResolvedValue(undefined)
  m.unavailable.mockReturnValue(false)
  m.vip.mockReturnValue(false)
})

describe('POST /api/v1/settings/encryption/recovery-key', () => {
  it('returns the recovery key once, never cached', async () => {
    m.create.mockResolvedValue('ABCD-EFGH')
    const res = await create(req())
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ data: { recoveryKey: 'ABCD-EFGH' } })
    expect(m.create).toHaveBeenCalledWith(ACTOR, { replace: false })
  })

  // roadmap#311 review I9: a recovery key that leaked is replaced.
  it('replaces the existing one when asked', async () => {
    m.create.mockResolvedValue('NEW-KEY')
    const res = await create(req({ replace: true }))
    expect(res.status).toBe(201)
    expect(m.create).toHaveBeenCalledWith(ACTOR, { replace: true })
  })

  it('answers 409 when one already exists', async () => {
    m.create.mockRejectedValue(new RecoveryKeyExistsError())
    expect((await create(req())).status).toBe(409)
  })

  // The card says "see the server log": the cause is written there.
  it('writes an unexpected failure to the server log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.create.mockRejectedValue(new Error('key k1 is wrapped by vault:transit/x, which this process is not configured for'))
    await expect(create(req({ replace: true }))).rejects.toThrow('not configured')
    expect(log).toHaveBeenCalledWith('[encryption] the recovery key could not be created:', expect.stringContaining('key k1 is wrapped by vault:transit/x'))
    log.mockRestore()
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await create(req())).status).toBe(403)
    expect(m.create).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/settings/encryption/recover', () => {
  it('moves the keys with the recovery key', async () => {
    m.recover.mockResolvedValue({ moved: 3, kekReset: false })
    const res = await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { moved: 3, available: true, opensOnVip: false, kekReset: false } })
    expect(m.recover).toHaveBeenCalledWith('ABCD-EFGH', ACTOR)
  })

  it('says when the KMS set from the settings card was put aside for the installation configuration', async () => {
    m.recover.mockResolvedValue({ moved: 2, kekReset: true })
    const res = await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect((await res.json()).data.kekReset).toBe(true)
  })

  // Found at the lab: on a node address of an HA install, ProxCenter opens on
  // the VIP, which comes back only with the orchestrators (up to a minute).
  it('says when ProxCenter opens on the VIP of the cluster, from the address it was reached on', async () => {
    m.recover.mockResolvedValue({ moved: 3, kekReset: false })
    m.vip.mockImplementation((host: string) => host === '10.42.0.41')
    const res = await recover(new Request('http://10.42.0.41/api/v1/settings/encryption/recover', { method: 'POST', headers: { 'Content-Type': 'application/json', host: '10.42.0.41' }, body: JSON.stringify({ recoveryKey: 'ABCD' }) }) as any)
    expect(await res.json()).toEqual({ data: { moved: 3, available: true, opensOnVip: true, kekReset: false } })
  })

  it('reloads the keys at once, so this process serves again without waiting for its next refresh', async () => {
    m.recover.mockResolvedValue({ moved: 2, kekReset: false })
    await recover(req({ recoveryKey: 'ABCD-EFGH' }))
    expect(m.refresh).toHaveBeenCalledTimes(1)
  })

  it('still answers the moved count when the reload fails (the next refresh retries)', async () => {
    m.recover.mockResolvedValue({ moved: 2, kekReset: false })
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

  it('writes an unexpected failure to the server log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.recover.mockRejectedValue(new Error('vault answered 503'))
    await expect(recover(req({ recoveryKey: 'ABCD-EFGH' }))).rejects.toThrow('503')
    expect(log).toHaveBeenCalledWith('[encryption] the keys could not be recovered:', 'vault answered 503')
    log.mockRestore()
  })

  it('refuses anyone else while the keys are available', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await recover(req({ recoveryKey: 'X' }))).status).toBe(403)
  })

  // roadmap#311 review I4: with the keys lost, signing in may itself need
  // sealed secrets (TOTP seed, LDAP bind password, OIDC client secret): the
  // recovery key alone is the credential, and the tries are limited.
  it('takes the recovery key without a session while the keys are unavailable', async () => {
    m.unavailable.mockReturnValue(true)
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 401 }) })
    m.recover.mockResolvedValue({ moved: 2, kekReset: false })
    const res = await recover(req({ recoveryKey: 'ABCD' }, '192.0.2.7'))
    expect(res.status).toBe(200)
    expect(m.recover).toHaveBeenCalledWith('ABCD', { ip: '192.0.2.7' })
    expect(await res.json()).toEqual({ data: { moved: 2, available: false, opensOnVip: false, kekReset: false } })
  })

  it('limits the tries from one address without a session', async () => {
    m.unavailable.mockReturnValue(true)
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 401 }) })
    m.recover.mockRejectedValue(new InvalidRecoveryKeyError())
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) statuses.push((await recover(req({ recoveryKey: 'WRONG' }, '198.51.100.9'))).status)
    expect(statuses.slice(0, 10).every(s => s === 400)).toBe(true)
    expect(statuses.slice(10)).toEqual([429, 429])
  })
})
