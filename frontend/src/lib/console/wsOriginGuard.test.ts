/**
 * The origin guard of the console WebSockets (frontend/ws-proxy.mts, wired in
 * start.mts): a page of another origin may not open a console socket. The
 * guard runs outside the Next bundle and mirrors originIsOwn of
 * lib/http/crossOrigin.ts: both run here against the same cases.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { originIsOwn, trustedOriginsFromEnv } from '@/lib/http/crossOrigin'

const nodeRequire = createRequire(import.meta.url)
const ROOT = path.resolve(__dirname, '..', '..', '..')

// ws-proxy.mts loads the frontend .env at require time: keep it out of the other test files.
const ENV_BEFORE = { ...process.env }
let proxy: any

beforeAll(() => {
  proxy = nodeRequire(path.join(ROOT, 'ws-proxy.mts'))
})

afterAll(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ENV_BEFORE)) delete process.env[key]
  }
  Object.assign(process.env, ENV_BEFORE)
})

const ENV = { NEXTAUTH_URL: 'https://pxc.example.com:8443', APP_URL: 'https://console.example.com/some/path' }

// [origin, host, x-forwarded-host]
const CASES: Array<[string, string | undefined, string | undefined]> = [
  ['https://pxc.example.com', 'pxc.example.com', undefined],
  ['https://PXC.example.com', 'pxc.example.com', undefined],
  ['https://apps.example.com', 'pxc.example.com', undefined],
  ['https://pxc.example.com.evil.example', 'pxc.example.com', undefined],
  ['http://10.0.0.5:3000', '10.0.0.5:3000', undefined],
  ['http://10.0.0.5:9999', '10.0.0.5:3000', undefined],
  ['http://10.0.0.5', '10.0.0.5:3000', undefined],
  ['https://pxc.example.com', 'pxc.example.com:443', undefined],
  ['http://pxc.example.com', 'pxc.example.com:80', undefined],
  ['https://pxc.example.com', 'pxc.example.com:80', undefined],
  ['https://pxc.example.com:9443', 'pxc.example.com', undefined],
  ['https://pxc.example.com', 'frontend:3000', 'pxc.example.com'],
  ['https://pxc.example.com', 'frontend:3000', 'edge.example.net, pxc.example.com'],
  ['https://apps.example.com', 'frontend:3000', 'pxc.example.com'],
  ['http://[fd00::5]:3000', '[fd00::5]:3000', undefined],
  ['http://[fd00::6]:3000', '[fd00::5]:3000', undefined],
  ['https://pxc.example.com:8443', 'node1.example.com', undefined],
  ['http://pxc.example.com:8443', 'node1.example.com', undefined],
  ['https://console.example.com', 'frontend:3000', undefined],
  ['null', 'pxc.example.com', undefined],
  ['not a url', 'pxc.example.com', undefined],
  ['file:///etc/passwd', 'pxc.example.com', undefined],
  ['https://pxc.example.com', undefined, undefined],
  ['https://pxc.example.com', 'a b', undefined],
  ['https://pxc.example.com', 'user@pxc.example.com', undefined],
]

describe('wsOriginAllowed', () => {
  it.each(CASES)('agrees with originIsOwn for Origin %s, Host %s, X-Forwarded-Host %s', (origin, host, forwarded) => {
    const headers = { origin, ...(host === undefined ? {} : { host }), ...(forwarded === undefined ? {} : { 'x-forwarded-host': forwarded }) }

    expect(proxy.wsOriginAllowed(headers, ENV)).toBe(originIsOwn(origin, host, forwarded, trustedOriginsFromEnv(ENV), { portlessHostAnyPort: true }))
  })

  it('covers both verdicts in those cases', () => {
    const verdicts = new Set(CASES.map(([origin, host, forwarded]) => originIsOwn(origin, host, forwarded, trustedOriginsFromEnv(ENV), { portlessHostAnyPort: true })))

    expect([...verdicts].sort()).toEqual([false, true])
  })

  it('lets a client that is not a browser through: a browser always names its Origin on a WebSocket', () => {
    expect(proxy.wsOriginAllowed({ host: 'pxc.example.com' }, ENV)).toBe(true)
  })

  it('refuses a page of another origin of the same site, and another port of the host', () => {
    expect(proxy.wsOriginAllowed({ origin: 'https://apps.example.com', host: 'pxc.example.com' }, {})).toBe(false)
    expect(proxy.wsOriginAllowed({ origin: 'http://localhost:3899', host: 'localhost:3000' }, {})).toBe(false)
  })

  it('believes Sec-Fetch-Site where the browser sends it on a WebSocket (Firefox), behind a proxy that dropped the port too', () => {
    const behindNginx = { origin: 'https://pxc.example.com:9443', host: 'pxc.example.com' }

    expect(proxy.wsOriginAllowed({ ...behindNginx, 'sec-fetch-site': 'same-site' }, {})).toBe(false)
    expect(proxy.wsOriginAllowed({ ...behindNginx, 'sec-fetch-site': 'cross-site' }, {})).toBe(false)
    expect(proxy.wsOriginAllowed({ ...behindNginx, 'sec-fetch-site': 'same-origin' }, {})).toBe(true)
    // Chromium sends none on a WebSocket: the name decides.
    expect(proxy.wsOriginAllowed(behindNginx, {})).toBe(true)
    // The browser's word wins over the public URL, and over an Origin that cannot be read.
    expect(proxy.wsOriginAllowed({ origin: 'https://pxc.example.com:8443', host: 'node1.example.com', 'sec-fetch-site': 'same-site' }, ENV)).toBe(false)
    expect(proxy.wsOriginAllowed({ origin: 'https://pxc.example.com:8443', host: 'node1.example.com' }, ENV)).toBe(true)
    expect(proxy.wsOriginAllowed({ origin: 'null', host: 'pxc.example.com', 'sec-fetch-site': 'same-origin' }, {})).toBe(true)
  })

  it('compares the name alone for the standalone proxy, which listens on a port of its own', () => {
    const headers = { origin: 'http://localhost:3000', host: 'localhost:3001' }

    expect(proxy.wsOriginAllowed(headers, {})).toBe(false)
    expect(proxy.wsOriginAllowed(headers, {}, { anyPort: true })).toBe(true)
    expect(proxy.wsOriginAllowed({ ...headers, 'sec-fetch-site': 'same-site' }, {}, { anyPort: true })).toBe(true)
    expect(proxy.wsOriginAllowed({ origin: 'http://evil.example:3000', host: 'localhost:3001' }, {}, { anyPort: true })).toBe(false)
  })
})

describe('refuseForeignWsOrigin', () => {
  function fakeSocket() {
    return { end: vi.fn() }
  }

  it('answers 403 and closes when the handshake comes from another origin', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const socket = fakeSocket()
    const refused = proxy.refuseForeignWsOrigin({ url: '/api/internal/ws/shell/abc?x=1', headers: { origin: 'https://apps.example.com', host: 'pxc.example.com' } }, socket, {})

    expect(refused).toBe(true)
    expect(socket.end).toHaveBeenCalledTimes(1)
    expect(String(socket.end.mock.calls[0][0])).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n[\s\S]*Connection: close\r\n\r\n$/)
    expect(String(warn.mock.calls[0][0])).toContain('"https://apps.example.com"')
    expect(String(warn.mock.calls[0][0])).toContain('"/api/internal/ws/shell/…"')
    expect(String(warn.mock.calls[0][0])).not.toContain('abc')
    // A long path stays one bounded line.
    proxy.refuseForeignWsOrigin({ url: `/ws/${'x'.repeat(5000)}/abc`, headers: { origin: 'https://apps.example.com', host: 'pxc.example.com' } }, fakeSocket(), {})
    expect(String(warn.mock.calls[1][0]).length).toBeLessThan(600)
    warn.mockRestore()
  })

  it('leaves the socket alone for one of its own pages', () => {
    const socket = fakeSocket()

    expect(proxy.refuseForeignWsOrigin({ url: '/ws/console/abc', headers: { origin: 'https://pxc.example.com', host: 'pxc.example.com' } }, socket, {})).toBe(false)
    expect(socket.end).not.toHaveBeenCalled()
  })
})

describe('wiring', () => {
  it('start.mts checks the origin before it hands a console upgrade to the WebSocket server', () => {
    const startJs = readFileSync(path.join(ROOT, 'start.mts'), 'utf8')
    const guard = startJs.indexOf('if (refuseForeignWsOrigin(req, socket)) return')
    const upgrade = startJs.indexOf('wss.handleUpgrade(req, socket, head')

    expect(guard).toBeGreaterThan(-1)
    expect(upgrade).toBeGreaterThan(guard)
    expect(startJs).toContain("const { handleWsConnection, refuseForeignWsOrigin, WS_MAX_PAYLOAD_BYTES } = await import('./ws-proxy.mts')")
  })

  it('start.mts closes an upgrade that is neither a console nor the kubectl relay', () => {
    const startJs = readFileSync(path.join(ROOT, 'start.mts'), 'utf8')
    const route = startJs.slice(startJs.indexOf('const routeUpgrade = '), startJs.indexOf("server.on('upgrade', routeUpgrade)"))

    expect(route.trimEnd()).toMatch(/socket\.destroy\(\)\n  \}$/)
    expect(startJs).not.toContain('nextUpgradeHandler')
  })

  it('the standalone proxy checks it too, on the name alone', () => {
    const wsProxy = readFileSync(path.join(ROOT, 'ws-proxy.mts'), 'utf8')

    expect(wsProxy).toMatch(/verifyClient: \(info, done\) => done\(wsOriginAllowed\(info\.req\.headers, process\.env, \{ anyPort: true \}\), 403, 'Forbidden'\)/)
  })
})
