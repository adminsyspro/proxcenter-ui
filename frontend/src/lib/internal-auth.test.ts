import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { requireInternalCaller } from './internal-auth'

const PROXY_CALLER = 'proxcenter-ws-proxy'

function makeReq(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/internal/shell/consume', {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionId: 'x' }),
  })
}

describe('requireInternalCaller', () => {
  const originalSecret = process.env.APP_SECRET

  beforeEach(() => {
    process.env.APP_SECRET = 'shared-secret-for-tests'
  })

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.APP_SECRET
    } else {
      process.env.APP_SECRET = originalSecret
    }
  })

  it('returns null (allowed) when caller fingerprint and secret both match', async () => {
    const req = makeReq({
      'x-internal-caller': PROXY_CALLER,
      'x-internal-secret': 'shared-secret-for-tests',
    })
    expect(requireInternalCaller(req)).toBeNull()
  })

  it('returns 403 when the caller fingerprint header is missing', async () => {
    const req = makeReq({
      'x-internal-secret': 'shared-secret-for-tests',
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
  })

  it('returns 403 when the caller fingerprint header has the wrong value', async () => {
    const req = makeReq({
      'x-internal-caller': 'someone-else',
      'x-internal-secret': 'shared-secret-for-tests',
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
  })

  it('returns 403 when the shared secret is missing', async () => {
    const req = makeReq({
      'x-internal-caller': PROXY_CALLER,
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
  })

  it('returns 403 when the shared secret does not match', async () => {
    const req = makeReq({
      'x-internal-caller': PROXY_CALLER,
      'x-internal-secret': 'wrong-secret',
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
  })

  it('returns 403 when the provided secret is shorter than the expected one', async () => {
    // Different-length inputs exercise the early-return branch of the
    // constant-time compare. The function still must not throw.
    const req = makeReq({
      'x-internal-caller': PROXY_CALLER,
      'x-internal-secret': 'short',
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
  })

  it('returns 500 when APP_SECRET is unset on the server', async () => {
    delete process.env.APP_SECRET
    const req = makeReq({
      'x-internal-caller': PROXY_CALLER,
      'x-internal-secret': 'anything',
    })
    const res = requireInternalCaller(req)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(500)
  })
})

// roadmap#311: start.js draws the internal secret at each start; APP_SECRET
// is no longer a network credential in production.
describe('requireInternalCaller with the per-boot secret', () => {
  const ok = (secret: string) => makeReq({ 'x-internal-caller': PROXY_CALLER, 'x-internal-secret': secret })
  // start.js types the global as a string; a test also needs it unset.
  const setBootSecret = (value: string | undefined) => {
    (globalThis as { __pxcInternalSecret?: string }).__pxcInternalSecret = value
  }

  beforeEach(() => {
    vi.stubEnv('APP_SECRET', 'the-app-secret')
    setBootSecret('per-boot-secret')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    setBootSecret(undefined)
  })

  it('accepts the secret drawn at this start', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(requireInternalCaller(ok('per-boot-secret'))).toBeNull()
  })

  it('refuses APP_SECRET in production', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(requireInternalCaller(ok('the-app-secret'))!.status).toBe(403)
  })

  it('answers 500 in production when start.js drew no secret', () => {
    vi.stubEnv('NODE_ENV', 'production')
    setBootSecret(undefined)
    expect(requireInternalCaller(ok('the-app-secret'))!.status).toBe(500)
  })

  it('falls back to APP_SECRET outside production, where ws-proxy may run alone', () => {
    vi.stubEnv('NODE_ENV', 'development')
    setBootSecret(undefined)
    expect(requireInternalCaller(ok('the-app-secret'))).toBeNull()
  })
})
