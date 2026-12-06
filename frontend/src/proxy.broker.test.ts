import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getTokenMock } = vi.hoisted(() => ({ getTokenMock: vi.fn<() => Promise<any>>() }))

vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }))
vi.mock('@/lib/demo/demo-api', () => ({ demoResponse: () => null }))

import { NextRequest } from 'next/server'

import { proxy } from './proxy'

const request = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://test.local${path}`, { headers })

beforeEach(() => {
  vi.clearAllMocks()
  getTokenMock.mockResolvedValue(null)
  delete process.env.DEMO_MODE
  process.env.VDI_BROKER_INTERNAL_TOKEN = 'broker-secret-token'
})

describe('/api/broker/ is reachable only through the broker listener', () => {
  it('answers 404 without the broker token', async () => {
    const res = await proxy(request('/api/broker/v1/status') as any)
    expect(res.status).toBe(404)
  })

  it('answers 404 to a wrong token, a token of another length and an empty one', async () => {
    for (const t of ['broker-secret-tokeN', 'short', '']) {
      const res = await proxy(request('/api/broker/v1/status', { 'x-pxc-broker-token': t }) as any)
      expect(res.status).toBe(404)
    }
  })

  it('answers 404 when the server has no token at all, whatever is sent', async () => {
    delete process.env.VDI_BROKER_INTERNAL_TOKEN
    delete process.env.APP_SECRET
    const res = await proxy(request('/api/broker/v1/status', { 'x-pxc-broker-token': '' }) as any)
    expect(res.status).toBe(404)
  })

  it('lets a request with the right token through, without a user session, keeping the broker headers', async () => {
    const res = await proxy(request('/api/broker/v1/me/desktops', {
      'x-pxc-broker-token': 'broker-secret-token',
      'x-pxc-broker-identity': 'eyJwb3J0YWxJZCI6InAxIn0',
      'x-pxc-entry': 'forged',
      'x-pxc-path': '/api/v1/forged',
    }) as any)
    expect(res.headers.get('x-middleware-next')).toBe('1')
    expect(res.headers.get('x-middleware-request-x-pxc-broker-token')).toBe('broker-secret-token')
    expect(res.headers.get('x-middleware-request-x-pxc-broker-identity')).toBe('eyJwb3J0YWxJZCI6InAxIn0')
    // every other client x-pxc-* header is still dropped
    const overridden = res.headers.get('x-middleware-override-headers') || ''
    expect(overridden).not.toContain('x-pxc-entry')
    expect(overridden).not.toContain('x-pxc-path')
  })

  it('applies in demo mode too', async () => {
    process.env.DEMO_MODE = 'true'
    expect((await proxy(request('/api/broker/v1/status') as any)).status).toBe(404)
  })
})
