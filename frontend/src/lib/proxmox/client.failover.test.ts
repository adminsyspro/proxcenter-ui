import { createServer, type Server, type ServerResponse, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pveFetch, RECOVERY_PROBES, noteRecoveryProbe } from './client'
import { setNodeIps, incrementFailures, getFailureCount } from '../cache/nodeIpCache'

vi.mock('../connections/getConnection', () => ({ invalidateConnectionCache: vi.fn() }))
// No managed host rows unless a test says so: the node IP cache each test
// sets is then the whole list.
const managedHosts = vi.hoisted(() => ({ rows: [] as Array<{ ip: string }> }))
vi.mock('../db/prisma', () => ({
  prisma: {
    managedHost: {
      count: async () => managedHosts.rows.length,
      findMany: async () => managedHosts.rows,
    },
  },
}))
// The write guard (roadmap#58) would otherwise ask the database on every POST.
vi.mock('../license/exclusions', async importOriginal => ({ ...(await importOriginal<typeof import('../license/exclusions')>()), isConnectionLicenseExcluded: async () => false }))

const servers: Server[] = []
async function listen(host: string, handler: RequestListener, port = 0) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(port, host, resolve))
  return (server.address() as AddressInfo).port
}
/** A port nothing listens on, on any loopback address. */
async function freePort() {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}
function answer(res: ServerResponse, data = { ticket: 'test-ticket', port: 5900 }) {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ data }))
}
let sequence = 0
function connection(port: number) {
  const conn = { id: `failover-test-${++sequence}`, baseUrl: `http://127.0.0.2:${port}`, apiToken: 'test-token' }
  setNodeIps(conn.id, ['127.0.0.2', '127.0.0.1'], port, 'http')
  incrementFailures(conn.id)
  return conn
}
function failoverEntry(connId: string) {
  return (globalThis as any).__proxcenter_failover_url_cache__.get(connId)
}
/** Makes the next request the recovery probe, whatever the current backoff. */
function expire(connId: string) {
  failoverEntry(connId).cachedAt = Date.now() - 10 * 60_000
}
/** Makes the next probe the last one the primary needs to be taken back. */
function lastProbeDue(connId: string) {
  failoverEntry(connId).probeOk = RECOVERY_PROBES - 1
  expire(connId)
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
})

describe('effective response endpoint', () => {
  it('reports the endpoint that returned the ticket without mutating the configured URL', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = connection(port)
    await pveFetch(conn, '/version')
    let endpoint: string | undefined
    const result = await pveFetch(conn, '/nodes/pve2/qemu/100/vncproxy', { method: 'POST' }, {
      onResponse: url => { endpoint = url },
    })
    expect(result).toEqual({ ticket: 'test-ticket', port: 5900 })
    expect(endpoint).toBe(`http://127.0.0.1:${port}`)
    expect(conn.baseUrl).toBe(`http://127.0.0.2:${port}`)
  })

  it('reports independent endpoints for concurrent requests', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = connection(port)
    await pveFetch(conn, '/version')
    const direct = { ...conn, id: undefined, baseUrl: `http://127.0.0.1:${port}` }
    const endpoints: string[] = []
    await Promise.all([conn, direct].map(c => pveFetch(c, '/version', {}, { onResponse: url => endpoints.push(url) })))
    expect(endpoints).toEqual([direct.baseUrl, direct.baseUrl])
  })
})

describe('primary recovery probe', () => {
  it('lets concurrent requests use the fallback while only one request probes the primary', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = connection(port)
    await pveFetch(conn, '/version')
    let release!: () => void
    let seen!: () => void
    const received = new Promise<void>(resolve => { seen = resolve })
    const primaryHits: string[] = []
    await listen('127.0.0.2', (req, res) => {
      primaryHits.push(`${req.method} ${req.url}`)
      release = () => { res.writeHead(503); res.end('still down') }
      seen()
    }, port)
    expire(conn.id)
    const probing = pveFetch(conn, '/cluster/resources')
    await received
    const results = await Promise.race([
      Promise.all([pveFetch(conn, '/nodes'), pveFetch(conn, '/cluster/resources')]),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 1000)),
    ])
    // Release every outstanding response even on the old broken implementation.
    for (const server of servers) if ((server.address() as AddressInfo)?.address === '127.0.0.2') server.closeAllConnections()
    release()
    await probing
    expect(results).not.toBe('blocked')
    expect(primaryHits).toEqual(['GET /api2/json/version'])
  })

  it('probes with a read and sends a write only once when the primary recovers', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = connection(port)
    await pveFetch(conn, '/version')
    const primaryHits: string[] = []
    await listen('127.0.0.2', (req, res) => { primaryHits.push(`${req.method} ${req.url}`); answer(res) }, port)
    lastProbeDue(conn.id)
    let endpoint: string | undefined
    await pveFetch(conn, '/nodes/pve2/termproxy', { method: 'POST' }, { onResponse: url => { endpoint = url } })
    expect(primaryHits).toEqual(['GET /api2/json/version', 'POST /api2/json/nodes/pve2/termproxy'])
    expect(endpoint).toBe(conn.baseUrl)
  })
})

it('keeps serving reads from fallback if the primary fails immediately after its liveness probe', async () => {
  const port = await listen('127.0.0.1', (_req, res) => answer(res))
  const conn = connection(port)
  await pveFetch(conn, '/version')
  await listen('127.0.0.2', (req, res) => {
    if (req.url === '/api2/json/version') answer(res)
    else req.socket.resetAndDestroy()
  }, port)
  lastProbeDue(conn.id)
  let endpoint: string | undefined
  await expect(pveFetch(conn, '/nodes', {}, { onResponse: url => { endpoint = url } })).resolves.toBeDefined()
  expect(endpoint).toBe(`http://127.0.0.1:${port}`)
  expect((globalThis as any).__proxcenter_failover_url_cache__.get(conn.id).url).toBe(endpoint)
})


it('does not replay a failed write after a successful primary probe', async () => {
  const fallbackHits: string[] = []
  const port = await listen('127.0.0.1', (req, res) => { fallbackHits.push(req.method!); answer(res) })
  const conn = connection(port)
  await pveFetch(conn, '/version')
  fallbackHits.length = 0
  const primaryHits: string[] = []
  await listen('127.0.0.2', (req, res) => {
    primaryHits.push(`${req.method} ${req.url}`)
    if (req.url === '/api2/json/version') answer(res)
    else req.socket.resetAndDestroy()
  }, port)
  lastProbeDue(conn.id)
  await expect(pveFetch(conn, '/nodes/pve2/termproxy', { method: 'POST' })).rejects.toThrow()
  expect(primaryHits).toEqual(['GET /api2/json/version', 'POST /api2/json/nodes/pve2/termproxy'])
  expect(fallbackHits).toEqual([])
  expect((globalThis as any).__proxcenter_failover_url_cache__.get(conn.id).url).toBe(`http://127.0.0.1:${port}`)
})

it('uses the replacement fallback when the cache changes during the primary probe', async () => {
  let oldHits = 0
  const port = await listen('127.0.0.1', (_req, res) => { oldHits++; answer(res) })
  const conn = connection(port)
  await pveFetch(conn, '/version')
  oldHits = 0
  const replacementPort = await listen('127.0.0.1', (_req, res) => answer(res))
  const replacement = { url: `http://127.0.0.1:${replacementPort}`, cachedAt: Date.now() }
  await listen('127.0.0.2', (_req, res) => {
    ;(globalThis as any).__proxcenter_failover_url_cache__.set(conn.id, replacement)
    res.writeHead(503); res.end('down')
  }, port)
  expire(conn.id)
  let endpoint: string | undefined
  await pveFetch(conn, '/nodes', {}, { onResponse: url => { endpoint = url } })
  expect(endpoint).toBe(replacement.url)
  expect(oldHits).toBe(0)
  expect((globalThis as any).__proxcenter_failover_url_cache__.get(conn.id)).toBe(replacement)
})

it('preserves and uses a newer fallback when an in-flight request to the old one fails', async () => {
  let fail = false
  let conn: ReturnType<typeof connection>
  const replacementPort = await listen('127.0.0.1', (_req, res) => answer(res))
  const replacement = { url: `http://127.0.0.1:${replacementPort}`, cachedAt: Date.now() }
  const port = await listen('127.0.0.1', (req, res) => {
    if (!fail) return answer(res)
    ;(globalThis as any).__proxcenter_failover_url_cache__.set(conn.id, replacement)
    req.socket.resetAndDestroy()
  })
  conn = connection(port)
  await pveFetch(conn, '/version')
  fail = true
  let endpoint: string | undefined
  await expect(pveFetch(conn, '/nodes', {}, { onResponse: url => { endpoint = url } })).resolves.toBeDefined()
  expect(endpoint).toBe(replacement.url)
  expect((globalThis as any).__proxcenter_failover_url_cache__.get(conn.id)).toBe(replacement)
})

// roadmap#194: the first request that meets a dead primary used to fail with a
// 500 because the circuit only opens on the second failure. It now goes
// through another node once, for itself, and leaves the circuit closed.
describe('below the failure threshold', () => {
  function freshConnection(port: number, ips = ['127.0.0.2', '127.0.0.1']) {
    const conn = { id: `below-threshold-${++sequence}`, baseUrl: `http://127.0.0.2:${port}`, apiToken: 'test-token' }
    setNodeIps(conn.id, ips, port, 'http')
    return conn
  }
  const failoverCache = () => (globalThis as any).__proxcenter_failover_url_cache__ as Map<string, unknown> | undefined

  it('serves a write through a peer, once, without opening the circuit', async () => {
    const peerHits: string[] = []
    const port = await listen('127.0.0.1', (req, res) => { peerHits.push(`${req.method} ${req.url}`); answer(res) })
    const conn = freshConnection(port)
    let endpoint: string | undefined
    const result = await pveFetch(conn, '/nodes/pve2/qemu/100/vncproxy', { method: 'POST' }, {
      onResponse: url => { endpoint = url },
    })
    expect(result).toEqual({ ticket: 'test-ticket', port: 5900 })
    expect(endpoint).toBe(`http://127.0.0.1:${port}`)
    expect(peerHits).toEqual(['GET /api2/json/version', 'POST /api2/json/nodes/pve2/qemu/100/vncproxy'])
    expect(getFailureCount(conn.id)).toBe(1)
    expect(failoverCache()?.has(conn.id)).toBeFalsy()
  })

  it('keeps the threshold: the next failure still opens the circuit', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = freshConnection(port)
    await pveFetch(conn, '/nodes')
    expect(failoverCache()?.has(conn.id)).toBeFalsy()
    await pveFetch(conn, '/nodes')
    expect((failoverCache()?.get(conn.id) as any)?.url).toBe(`http://127.0.0.1:${port}`)
  })

  it('finds its peers in the managed hosts when the node IP cache is empty', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = { id: `below-threshold-${++sequence}`, baseUrl: `http://127.0.0.2:${port}`, apiToken: 'test-token' }
    managedHosts.rows = [{ ip: '127.0.0.1' }]
    try {
      let endpoint: string | undefined
      await pveFetch(conn, '/nodes', {}, { onResponse: url => { endpoint = url } })
      expect(endpoint).toBe(`http://127.0.0.1:${port}`)
    } finally {
      managedHosts.rows = []
    }
  })

  it('rethrows the primary error when no peer answers', async () => {
    const conn = freshConnection(await freePort(), ['127.0.0.2', '127.0.0.3'])
    await expect(pveFetch(conn, '/nodes')).rejects.toThrow(/ECONNREFUSED/)
    expect(getFailureCount(conn.id)).toBe(1)
  })

  it('still fails fast on a standalone node', async () => {
    const conn = freshConnection(await freePort(), ['127.0.0.2'])
    await expect(pveFetch(conn, '/nodes')).rejects.toThrow(/ECONNREFUSED/)
    expect(getFailureCount(conn.id)).toBe(0)
  })

  it('honours the caller signal while it looks for a peer', async () => {
    const controller = new AbortController()
    const peerHits: string[] = []
    // The peer takes the probe, then the caller goes away before any answer.
    const port = await listen('127.0.0.1', req => { peerHits.push(req.url!); controller.abort() })
    const conn = freshConnection(port)
    await expect(pveFetch(conn, '/nodes', { signal: controller.signal })).rejects.toThrow(/ECONNREFUSED/)
    expect(peerHits).toEqual(['/api2/json/version'])
  })

  it('never replays a write whose connection was reset after it was sent', async () => {
    const peerHits: string[] = []
    const port = await listen('127.0.0.1', (req, res) => { peerHits.push(req.url!); answer(res) })
    const conn = freshConnection(port)
    await listen('127.0.0.2', req => { req.socket.resetAndDestroy() }, port)
    await expect(pveFetch(conn, '/nodes/pve2/qemu', { method: 'POST' })).rejects.toThrow()
    expect(peerHits).toEqual([])
    expect(getFailureCount(conn.id)).toBe(1)
  })

  it('does not go through a peer on an answer the primary rejected', async () => {
    const peerHits: string[] = []
    const port = await listen('127.0.0.1', (req, res) => { peerHits.push(req.url!); answer(res) })
    const conn = freshConnection(port)
    await listen('127.0.0.2', (_req, res) => { res.writeHead(500); res.end('boom') }, port)
    await expect(pveFetch(conn, '/nodes')).rejects.toThrow(/PVE 500/)
    expect(peerHits).toEqual([])
    expect(getFailureCount(conn.id)).toBe(0)
  })
})

it('probes failover candidates with a read, so the scan sends a write only once', async () => {
  const hits: string[] = []
  const port = await listen('127.0.0.1', (req, res) => { hits.push(`${req.method} ${req.url}`); answer(res) })
  const conn = connection(port)
  await pveFetch(conn, '/nodes/pve2/qemu', { method: 'POST' })
  expect(hits).toEqual(['GET /api2/json/version', 'POST /api2/json/nodes/pve2/qemu'])
})

describe('primary recovery hysteresis (roadmap#310)', () => {
  it('takes the primary back only after several probes in a row', async () => {
    const fallbackHits: string[] = []
    const port = await listen('127.0.0.1', (req, res) => { fallbackHits.push(req.url!); answer(res) })
    const conn = connection(port)
    await pveFetch(conn, '/version')
    const primaryHits: string[] = []
    await listen('127.0.0.2', (req, res) => { primaryHits.push(req.url!); answer(res) }, port)

    for (let i = 1; i < RECOVERY_PROBES; i++) {
      fallbackHits.length = 0
      expire(conn.id)
      await pveFetch(conn, '/nodes')
      // The probe reached the primary, the read itself stayed on the fallback.
      expect(primaryHits).toHaveLength(i)
      expect(fallbackHits).toEqual(['/api2/json/nodes'])
      expect(failoverEntry(conn.id)).toMatchObject({ probeOk: i, probeDelayMs: 30_000 })
    }

    expire(conn.id)
    let endpoint: string | undefined
    await pveFetch(conn, '/nodes', {}, { onResponse: url => { endpoint = url } })
    expect(endpoint).toBe(conn.baseUrl)
    expect(failoverEntry(conn.id)).toBeUndefined()
  })

  it('restarts the count and doubles the wait after a failed probe', async () => {
    const port = await listen('127.0.0.1', (_req, res) => answer(res))
    const conn = connection(port)
    await pveFetch(conn, '/version')
    let up = true
    await listen('127.0.0.2', (req, res) => {
      if (up) answer(res)
      else req.socket.resetAndDestroy()
    }, port)

    expire(conn.id)
    await pveFetch(conn, '/nodes')
    expect(failoverEntry(conn.id).probeOk).toBe(1)

    up = false
    const delays: number[] = []
    for (let i = 0; i < 5; i++) {
      expire(conn.id)
      await pveFetch(conn, '/nodes')
      delays.push(failoverEntry(conn.id).probeDelayMs)
      expect(failoverEntry(conn.id).probeOk).toBe(0)
    }
    expect(delays).toEqual([120_000, 240_000, 480_000, 480_000, 480_000])
  })

  it('counts the probes on the entry itself', () => {
    const entry = { url: 'http://127.0.0.1:1', cachedAt: 0 }
    expect(noteRecoveryProbe(entry, true)).toBe(false)
    expect(noteRecoveryProbe(entry, true)).toBe(false)
    expect(noteRecoveryProbe(entry, true)).toBe(true)
    expect(entry.cachedAt).toBeGreaterThan(0)
  })
})
