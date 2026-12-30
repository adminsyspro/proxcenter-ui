import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getTokenMock, demoResponseMock } = vi.hoisted(() => ({
  getTokenMock: vi.fn<() => Promise<any>>(),
  demoResponseMock: vi.fn<() => Response | null>(),
}))

vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }))
// Something answers on the VIP (a TCP probe in the proxy).
vi.mock('@/lib/ha/vipServing', () => ({ vipServing: async () => true }))
vi.mock('@/lib/demo/demo-api', () => ({ demoResponse: demoResponseMock }))

import { NextRequest } from 'next/server'

import { proxy } from './proxy'

const HOST = 'pxc.example.com'
const SAME_SITE = { origin: 'https://apps.example.com', 'sec-fetch-site': 'same-site' }
const CROSS_SITE = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }
const OWN = { origin: `https://${HOST}`, 'sec-fetch-site': 'same-origin' }
const REFUSED = { error: 'Cross-origin request refused', code: 'CROSS_ORIGIN_REQUEST' }

function request(path: string, method: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://${HOST}${path}`, { method, headers: { host: HOST, ...headers } })
}

beforeEach(() => {
  getTokenMock.mockResolvedValue({ id: 'u1', sid: 's1' })
  demoResponseMock.mockReturnValue(null)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  delete process.env.DEMO_MODE
})

describe('writes to /api from another origin', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses a %s made by a page of another origin of the same site, before the session is read', async (method) => {
    const res = await proxy(request('/api/v1/favorites', method, SAME_SITE))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual(REFUSED)
    expect(getTokenMock).not.toHaveBeenCalled()
  })

  it('refuses a cross-site write', async () => {
    const res = await proxy(request('/api/v1/users', 'POST', CROSS_SITE))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual(REFUSED)
  })

  it('says what it refused in the log, on one bounded line whatever the Origin holds', async () => {
    await proxy(request('/api/v1/favorites', 'POST', { origin: `https://evil.example/"quoted" ${'x'.repeat(5000)}`, 'sec-fetch-site': 'cross-site' }))

    expect(console.warn).toHaveBeenCalledTimes(1)
    const line = String(vi.mocked(console.warn).mock.calls[0][0])

    expect(line).toContain('POST "/api/v1/favorites"')
    expect(line).toContain('(cross_site)')
    expect(line).toContain(String.raw`origin="https://evil.example/\"quoted\"`)
    expect(line).toContain('sec-fetch-site="cross-site"')
    expect(line.length).toBeLessThan(600)
    expect(line).not.toMatch(/[\r\n]/)
  })

  it('tells an administrator what the Origin was compared with when the browser said nothing', async () => {
    await proxy(request('/api/v1/favorites', 'POST', { origin: 'http://apps.example.com' }))
    const line = String(vi.mocked(console.warn).mock.calls[0][0])

    expect(line).toContain('(foreign_origin)')
    expect(line).toContain('sec-fetch-site=-')
    expect(line).toContain("neither the request's Host, its X-Forwarded-Host, NEXTAUTH_URL nor APP_URL")
  })

  it('lets the UI write: same origin', async () => {
    const res = await proxy(request('/api/v1/favorites', 'POST', OWN))

    expect(res.status).toBe(200) // NextResponse.next()
    expect(getTokenMock).toHaveBeenCalled()
  })

  it('lets a caller that is not a browser write: no Origin, no Sec-Fetch-Site', async () => {
    expect((await proxy(request('/api/v1/favorites', 'POST'))).status).toBe(200)
  })

  it('never refuses a read', async () => {
    expect((await proxy(request('/api/v1/favorites', 'GET', CROSS_SITE))).status).toBe(200)
    expect((await proxy(request('/api/v1/favorites', 'HEAD', SAME_SITE))).status).toBe(200)
  })

  it('falls back on Origin against the host when the browser sends no Sec-Fetch-Site (plain HTTP)', async () => {
    expect((await proxy(request('/api/v1/favorites', 'POST', { origin: `http://${HOST}` }))).status).toBe(200)
    expect((await proxy(request('/api/v1/favorites', 'POST', { origin: 'http://apps.example.com' }))).status).toBe(403)
    expect((await proxy(request('/api/v1/favorites', 'POST', { origin: 'null' }))).status).toBe(403)
  })

  it('reads the public host a reverse proxy names', async () => {
    const behind = { host: 'frontend:3000', 'x-forwarded-host': 'pxc.example.com' }

    expect((await proxy(request('/api/v1/favorites', 'POST', { ...behind, origin: 'https://pxc.example.com' }))).status).toBe(200)
    expect((await proxy(request('/api/v1/favorites', 'POST', { ...behind, origin: 'https://apps.example.com' }))).status).toBe(403)
  })

  it('covers the routes that need no session', async () => {
    getTokenMock.mockResolvedValue(null)
    for (const path of ['/api/v1/auth/setup', '/api/internal/shell/consume', '/api/health']) {
      expect((await proxy(request(path, 'POST', SAME_SITE))).status).toBe(403)
      expect((await proxy(request(path, 'POST'))).status).toBe(200)
    }
  })

  it('leaves NextAuth its own routes: they carry its CSRF token, and an identity provider posts to them', async () => {
    getTokenMock.mockResolvedValue(null)
    expect((await proxy(request('/api/auth/callback/credentials', 'POST', CROSS_SITE))).status).toBe(200)
    expect((await proxy(request('/api/auth/signout', 'POST', SAME_SITE))).status).toBe(200)
    // Only /api/auth and what is under it: a look-alike prefix is checked.
    expect((await proxy(request('/api/authx', 'POST', SAME_SITE))).status).toBe(403)
  })

  it('leaves pages alone: only /api writes', async () => {
    expect((await proxy(request('/home', 'POST', SAME_SITE))).status).toBe(200)
  })
})

describe('API tokens are not a cookie: where the call comes from does not matter', () => {
  const bearer = { authorization: 'Bearer pxc_abcdefgh123' }

  it('lets a pxc_ call through on a route of the public API, whatever its Origin', async () => {
    const res = await proxy(request('/api/v1/admin/evpn-zones', 'POST', { ...bearer, ...CROSS_SITE }))

    expect(res.status).toBe(200)
    expect(res.headers.get('x-middleware-request-x-pxc-entry')).toBe('evpn-zone-create')
    expect(getTokenMock).not.toHaveBeenCalled()
  })

  it('still answers its 405 to a method the route does not expose', async () => {
    const res = await proxy(request('/api/v1/vms', 'POST', { ...bearer, ...CROSS_SITE }))

    expect(res.status).toBe(405)
  })

  it('checks a pxc_ header outside the public API: that request would run on the cookie', async () => {
    const res = await proxy(request('/api/v1/favorites', 'POST', { ...bearer, ...CROSS_SITE }))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual(REFUSED)
  })

  it('checks another kind of Authorization on a public API route', async () => {
    const res = await proxy(request('/api/v1/admin/evpn-zones', 'POST', { authorization: 'Basic dTpw', ...CROSS_SITE }))

    expect(res.status).toBe(403)
  })
})

describe('demo mode', () => {
  beforeEach(() => {
    process.env.DEMO_MODE = 'true'
  })

  it('refuses a write from another origin', async () => {
    const res = await proxy(request('/api/v1/favorites', 'POST', SAME_SITE))

    expect(res.status).toBe(403)
    expect(demoResponseMock).not.toHaveBeenCalled()
  })

  it('still answers its own page with the mock', async () => {
    demoResponseMock.mockReturnValue(Response.json({ demo: true }))
    const res = await proxy(request('/api/v1/favorites', 'POST', OWN))

    expect(await res.json()).toEqual({ demo: true })
  })
})

describe('origins trusted from the environment', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  async function freshProxy(env: Record<string, string>) {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)

    return (await import('./proxy')).proxy
  }

  it('lets the public URL write behind a proxy that dropped its published port from Host', async () => {
    const behind = { host: 'pxc.example.com', origin: 'https://pxc.example.com:8443' }

    expect((await proxy(request('/api/v1/favorites', 'POST', behind))).status).toBe(403)
    const fresh = await freshProxy({ NEXTAUTH_URL: 'https://pxc.example.com:8443' })

    expect((await fresh(request('/api/v1/favorites', 'POST', behind))).status).toBe(200)
    // The browser's word still wins over the public URL.
    expect((await fresh(request('/api/v1/favorites', 'POST', { ...behind, 'sec-fetch-site': 'same-site' }))).status).toBe(403)
  })

  it('lets the origin of APP_URL write behind a proxy that rewrites Host, and no other', async () => {
    const fresh = await freshProxy({ APP_URL: 'https://pxc.example.com' })

    expect((await fresh(request('/api/v1/favorites', 'POST', { host: 'frontend:3000', origin: 'https://pxc.example.com' }))).status).toBe(200)
    expect((await fresh(request('/api/v1/favorites', 'POST', { host: 'frontend:3000', origin: 'https://apps.example.com' }))).status).toBe(403)
  })

  it('refuses a cross-site write before the HA redirect, and still redirects its own', async () => {
    const fresh = await freshProxy({ HA_ENABLED: 'true', VIP: '192.0.2.100', NEXTAUTH_SECRET: 'test-secret' })
    const node = { host: '192.0.2.101:3000' }

    expect((await fresh(request('/api/v1/favorites', 'POST', { ...node, ...SAME_SITE }))).status).toBe(403)
    expect((await fresh(request('/api/v1/favorites', 'POST', { ...node, origin: 'http://192.0.2.101:3000' }))).status).toBe(302)
  })
})

describe('content type of a write to /api', () => {
  const FORM_TYPES = ['text/plain', 'text/plain;charset=UTF-8', 'Application/X-WWW-Form-Urlencoded', 'multipart/form-data; boundary=x']

  it.each(FORM_TYPES)('refuses %s: a route reads JSON', async (type) => {
    const res = await proxy(request('/api/v1/users', 'POST', { ...OWN, 'content-type': type }))

    expect(res.status).toBe(415)
    expect(await res.json()).toEqual({
      error: 'Unsupported Content-Type: send the body as application/json',
      code: 'UNSUPPORTED_CONTENT_TYPE',
    })
    expect(getTokenMock).not.toHaveBeenCalled()
  })

  it('refuses it without a body or without an Origin too, and in demo mode', async () => {
    expect((await proxy(request('/api/v1/connections/c/guests/qemu/n/100/stop', 'POST', { 'content-type': 'text/plain', 'content-length': '0' }))).status).toBe(415)
    process.env.DEMO_MODE = 'true'
    expect((await proxy(request('/api/v1/users', 'POST', { 'content-type': 'text/plain' }))).status).toBe(415)
  })

  it.each([undefined, 'application/json', 'application/json; charset=utf-8', 'application/octet-stream', 'application/yaml'])('lets %s through', async (type) => {
    const headers: Record<string, string> = type ? { ...OWN, 'content-type': type } : OWN

    expect((await proxy(request('/api/v1/users', 'POST', headers))).status).toBe(200)
  })

  it.each([
    '/api/v1/admin/config-backup/inspect',
    '/api/v1/admin/config-backup/import',
    '/api/v1/settings/branding/logo',
    '/api/v1/settings/login-background',
  ])('takes a file form on %s, and no other form type', async (path) => {
    expect((await proxy(request(path, 'POST', { ...OWN, 'content-type': 'multipart/form-data; boundary=x' }))).status).toBe(200)
    expect((await proxy(request(path, 'POST', { ...OWN, 'content-type': 'text/plain' }))).status).toBe(415)
  })

  it('leaves reads, the sign-in routes and an API token on the public API alone', async () => {
    expect((await proxy(request('/api/v1/users', 'GET', { 'content-type': 'text/plain' }))).status).toBe(200)
    expect((await proxy(request('/api/auth/callback/credentials', 'POST', { ...OWN, 'content-type': 'application/x-www-form-urlencoded' }))).status).toBe(200)
    const token = { authorization: 'Bearer pxc_x', 'content-type': 'application/x-www-form-urlencoded' }

    expect((await proxy(request('/api/v1/vms', 'POST', token))).status).not.toBe(415)
    expect((await proxy(request('/api/v1/users/x/unknown', 'POST', token))).status).toBe(415)
  })
})
