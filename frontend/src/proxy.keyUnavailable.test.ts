// roadmap#311: when the data keys cannot be loaded (key-encrypting key
// missing or unreachable), every page shows one explicit state page and
// every API answers 503, instead of failing on each secret it touches.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getTokenMock } = vi.hoisted(() => ({ getTokenMock: vi.fn<() => Promise<any>>() }))

vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }))
// Something answers on the VIP (a TCP probe in the proxy).
vi.mock('@/lib/ha/vipServing', () => ({ vipServing: async () => true }))

import { NextRequest } from 'next/server'

import { setKeyringUnavailable } from '@/lib/crypto/keyring/state'

import { proxy } from './proxy'

const get = (path: string) => proxy(new NextRequest(`http://test.local${path}`))

beforeEach(() => {
  getTokenMock.mockResolvedValue({ sub: 'u1', id: 'u1' })
  setKeyringUnavailable('PROXCENTER_KEK_FILE cannot be read')
})

afterEach(() => {
  setKeyringUnavailable(undefined)
})

describe('proxy while the keyring is unavailable', () => {
  it('answers 503 key_unavailable on an API', async () => {
    const res = await get('/api/v1/connections')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'key_unavailable' })
  })

  it('sends pages to the state page', async () => {
    const res = await get('/home')
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('http://test.local/key-unavailable')
  })

  // The recovery key is used exactly then, on the state page: signing in and
  // the encryption routes (super admin only) stay reachable.
  it.each(['/api/health', '/api/health/live', '/key-unavailable', '/login', '/api/auth/session', '/api/v1/settings/encryption/recover'])('lets %s through', async path => {
    const res = await get(path)
    expect(res.status).not.toBe(503)
    expect(res.headers.get('location')).toBeNull()
  })

  // roadmap#311 review M3: only the recovery route of the encryption API.
  it.each(['/settings', '/api/v1/settings/encryptionx', '/api/v1/settings/encryption', '/api/v1/settings/encryption/rotate', '/api/v1/settings/encryption/recovery-key'])('still gates %s', async path => {
    const res = await get(path)
    expect(res.status === 503 || res.headers.get('location') === 'http://test.local/key-unavailable').toBe(true)
  })

  // roadmap#311 review I4, found at the lab: without the keys, signing in
  // may need sealed secrets; the recovery route is reached without a session
  // (it checks the recovery key itself), never with forged x-pxc-* headers.
  it('lets a request without a session reach the recovery route, without x-pxc-* headers', async () => {
    getTokenMock.mockResolvedValue(null)
    const res = await proxy(new NextRequest('http://test.local/api/v1/settings/encryption/recover', { method: 'POST', headers: { host: 'test.local', origin: 'http://test.local', 'x-pxc-principal': 'forged' } }))
    expect(res.status).not.toBe(401)
    expect(res.headers.get('x-middleware-next')).toBe('1')
    expect(res.headers.get('x-middleware-request-x-pxc-principal')).toBeNull()
  })

  it('control: with the keys back, the recovery route needs a session again', async () => {
    setKeyringUnavailable(undefined)
    getTokenMock.mockResolvedValue(null)
    const res = await proxy(new NextRequest('http://test.local/api/v1/settings/encryption/recover', { method: 'POST', headers: { host: 'test.local', origin: 'http://test.local' } }))
    expect(res.status).toBe(401)
  })

  it('never names the cause to the client', async () => {
    const res = await get('/api/v1/connections')
    expect(JSON.stringify(await res.json())).not.toContain('PROXCENTER_KEK_FILE')
  })

  it('goes back to normal once the keyring loads', async () => {
    setKeyringUnavailable(undefined)
    const res = await get('/api/v1/connections')
    expect(res.status).not.toBe(503)
  })

  // roadmap#311 review M8: the state page is no form to leave reachable.
  it('sends the state page home once the keys are back', async () => {
    setKeyringUnavailable(undefined)
    const res = await get('/key-unavailable')
    expect(res.headers.get('location')).toBe('http://test.local/home')
  })
})

// In HA the virtual IP follows a healthy orchestrator, and every orchestrator
// stops while the keys are unavailable: the VIP is gone, so a node address
// must serve the recovery itself instead of sending it to the VIP.
describe('in HA, while the keyring is unavailable', () => {
  const nodeGet = async (path: string) => {
    vi.resetModules()
    vi.stubEnv('HA_ENABLED', 'true')
    vi.stubEnv('VIP', '192.0.2.100')
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret')
    const { proxy: haProxy } = await import('./proxy')
    return haProxy(new NextRequest(`https://192.0.2.101${path}`, { headers: { host: '192.0.2.101' } }))
  }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(['/key-unavailable', '/login', '/api/auth/session', '/api/v1/settings/encryption/recover'])('serves %s on the node address', async path => {
    const res = await nodeGet(path)
    expect(res.headers.get('location') ?? '').not.toContain('192.0.2.100')
  })

  it('sends a page to the state page of the same node', async () => {
    const res = await nodeGet('/home')
    expect(res.headers.get('location')).toBe('https://192.0.2.101/key-unavailable')
  })

  it('control: once the keys are back, the node sends pages to the VIP again', async () => {
    setKeyringUnavailable(undefined)
    const res = await nodeGet('/home')
    expect(res.headers.get('location')).toContain('192.0.2.100')
  })
})
