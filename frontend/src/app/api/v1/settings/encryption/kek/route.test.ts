import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ guard: vi.fn(), set: vi.fn(), refresh: vi.fn(), feature: vi.fn(), load: vi.fn(), stored: vi.fn(), specs: [] as unknown[] }))
vi.mock('@/lib/tls/guard', () => ({ requireTlsAdmin: m.guard }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ requireFeature: m.feature }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (spec: unknown, handler: unknown) => { m.specs.push(spec); return handler } }))
vi.mock('@/lib/crypto/keyring/state', () => ({ requestRefresh: m.refresh }))
vi.mock('@/lib/crypto/keyring/kekSettingsStore', async () => {
  class KekChangeInProgressError extends Error {}
  class RecoveryKeyRequiredError extends Error {}
  class KekTestFailedError extends Error {}
  return { setKekFromCard: m.set, loadStoredKek: m.load, KekChangeInProgressError, RecoveryKeyRequiredError, KekTestFailedError }
})
vi.mock('@/lib/crypto/keyring/kekSettings', async () => {
  class KekSettingsError extends Error {}
  return { KekSettingsError, storedKek: m.stored }
})

const { PUT } = await import('./route')
const store = await import('@/lib/crypto/keyring/kekSettingsStore')
const { KekSettingsError } = await import('@/lib/crypto/keyring/kekSettings')

const put = (body: unknown) => PUT(new Request('http://x/api/v1/settings/encryption/kek', { method: 'PUT', body: JSON.stringify(body) }))
const ovh = { kind: 'ovh', settings: { PROXCENTER_KEK_OVH_TOKEN: 'pat-1' } }

beforeEach(() => {
  for (const f of Object.values(m)) if (typeof f === 'function') f.mockReset()
  m.guard.mockResolvedValue({ denied: null, userId: 'admin-1', userEmail: 'admin@test.local' })
  m.feature.mockResolvedValue(null)
  m.stored.mockReturnValue(undefined)
})

describe('the external KMS is Enterprise (key_management)', () => {
  const unlicensed = () => m.feature.mockResolvedValue(new Response(JSON.stringify({ error: 'Feature not licensed' }), { status: 403 }))

  it('refuses setting a KMS without the licence, and changes nothing', async () => {
    unlicensed()
    const res = await put(ovh)
    expect(res.status).toBe(403)
    expect(m.feature).toHaveBeenCalledWith('key_management')
    expect(m.set).not.toHaveBeenCalled()
  })

  it('always lets the installation configuration back, licence or not', async () => {
    unlicensed()
    m.set.mockResolvedValue({ ref: 'appsecret:v1', changed: true })
    expect((await put({ kind: 'config' })).status).toBe(200)
    expect(m.feature).not.toHaveBeenCalled()
  })

  // A lapsed licence never strands the KMS in place: its credential can still
  // be replaced (a leaked token), only another KMS needs the licence.
  it('lets the KMS already in place take a new credential without the licence', async () => {
    unlicensed()
    m.stored.mockReturnValue({ current: { PROXCENTER_KEK_PROVIDER: 'ovh' }, previous: null })
    m.set.mockResolvedValue({ ref: 'ovh:o/k', changed: false })
    expect((await put(ovh)).status).toBe(200)
    expect(m.load).toHaveBeenCalled()
    expect(m.feature).not.toHaveBeenCalled()
  })

  it('refuses another KMS than the one in place without the licence', async () => {
    unlicensed()
    m.stored.mockReturnValue({ current: { PROXCENTER_KEK_PROVIDER: 'vault' }, previous: null })
    expect((await put(ovh)).status).toBe(403)
    expect(m.set).not.toHaveBeenCalled()
  })
})

describe('PUT /api/v1/settings/encryption/kek', () => {
  // The body holds a KMS login (a Vault role_id with its secret_id): a failure
  // row of the audit never keeps it (roadmap#311 security review).
  it('keeps the request body out of the audit', () => {
    expect(m.specs).toContainEqual(expect.objectContaining({ action: 'encryption.set_kek', omitRequestBody: true }))
  })

  it('sets the key-encrypting key in the name of the caller, and reloads the keys', async () => {
    m.set.mockResolvedValue({ ref: 'ovh:o/k', changed: true })
    const res = await put(ovh)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { ref: 'ovh:o/k', changed: true } })
    expect(m.set).toHaveBeenCalledWith({ kind: 'ovh', settings: ovh.settings }, { userId: 'admin-1', userEmail: 'admin@test.local' })
    expect(m.refresh).toHaveBeenCalled()
  })

  it('goes back to the installation configuration', async () => {
    m.set.mockResolvedValue({ ref: 'appsecret:v1', changed: true })
    expect((await put({ kind: 'config' })).status).toBe(200)
    expect(m.set).toHaveBeenCalledWith({ kind: 'config', settings: undefined }, expect.anything())
  })

  it('refuses anyone else', async () => {
    m.guard.mockResolvedValue({ denied: new Response(null, { status: 403 }) })
    expect((await put(ovh)).status).toBe(403)
    expect(m.set).not.toHaveBeenCalled()
  })

  it('refuses a body that is not a setting', async () => {
    expect((await put({ kind: 'file', settings: { PROXCENTER_KEK_FILE: '/etc/shadow' } })).status).toBe(400)
    expect((await put({ kind: 'ovh', settings: 'x' })).status).toBe(400)
    expect(m.set).not.toHaveBeenCalled()
  })

  it.each([
    [new KekSettingsError('PROXCENTER_KEK_OVH_KEY_ID is required'), 400, { error: 'invalid_settings', detail: 'PROXCENTER_KEK_OVH_KEY_ID is required' }],
    [new store.KekTestFailedError('ovh kms: HTTP 401'), 400, { error: 'kek_test_failed', detail: 'ovh kms: HTTP 401' }],
    [new store.RecoveryKeyRequiredError(), 409, { error: 'recovery_key_required' }],
    [new store.KekChangeInProgressError(), 409, { error: 'kek_change_in_progress' }],
  ])('answers %s with its own error', async (err, status, body) => {
    m.set.mockRejectedValue(err)
    const res = await put(ovh)
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual(body)
  })

  it('writes an unexpected failure to the server log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.set.mockRejectedValue(new Error('database down'))
    await expect(put(ovh)).rejects.toThrow('database down')
    expect(log).toHaveBeenCalledWith('[encryption] the key-encrypting key could not be set:', 'database down')
    log.mockRestore()
  })
})
