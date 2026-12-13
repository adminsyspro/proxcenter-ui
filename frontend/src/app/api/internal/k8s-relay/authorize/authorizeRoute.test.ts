import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ authorize: vi.fn() }))
vi.mock('@/lib/k8s/relay/authorize', () => ({ authorizeRelayCall: (...a: unknown[]) => m.authorize(...a) }))

import { POST } from './route'

const internal = { 'x-internal-caller': 'proxcenter-ws-proxy', 'x-internal-secret': 'secret' }
const body = { token: 'pxck_x', clusterId: 'c1', clientIp: '10.0.0.9' }

beforeEach(() => {
  vi.stubEnv('APP_SECRET', 'secret')
  m.authorize.mockReset().mockResolvedValue({ ok: true, identity: 'v1.a.b', cacheMs: 30000 })
})
afterEach(() => vi.unstubAllEnvs())

describe('POST /api/internal/k8s-relay/authorize', () => {
  it('is for start.js only: the internal secret is required', async () => {
    expect((await callRoute(POST, { method: 'POST', body })).status).toBe(403)
    expect((await callRoute(POST, { method: 'POST', body, headers: { ...internal, 'x-internal-secret': 'wrong' } })).status).toBe(403)
    expect(m.authorize).not.toHaveBeenCalled()
  })

  it('answers the verdict, never cached', async () => {
    const res = await callRoute(POST, { method: 'POST', body, headers: internal })
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(res)).toEqual({ ok: true, identity: 'v1.a.b', cacheMs: 30000 })
    expect(m.authorize).toHaveBeenCalledWith(body)
  })

  it('refuses a malformed request', async () => {
    for (const b of [{}, { token: 1, clusterId: 'c1' }, { token: 'pxck_x', clusterId: '../x' }, { token: 'pxck_x', clusterId: 'a'.repeat(65) }]) {
      expect((await callRoute(POST, { method: 'POST', body: b, headers: internal })).status).toBe(400)
    }
  })

  it('turns a failure into a refusal, never a pass', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.authorize.mockRejectedValue(new Error('db down'))
    expect(await readJson(await callRoute(POST, { method: 'POST', body, headers: internal }))).toMatchObject({ ok: false, status: 502 })
    quiet.mockRestore()
  })
})
