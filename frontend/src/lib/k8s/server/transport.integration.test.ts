/**
 * HARD GATE (Task 1): prove that the guarded transports we hand to
 * @kubernetes/client-node enforce BOTH on the real network dial:
 *   1. an SSRF IP guard (blocked IP -> dial refused, fail closed), and
 *   2. cluster TLS (custom CA, servername, rejectUnauthorized true by default).
 *
 * @kubernetes/client-node 2.x sends its API calls with undici's `fetch` and a
 * Dispatcher, and its WebSockets (as our own `https` callers) with a Node
 * https.Agent; see the note at the top of ssrf.ts. Every case runs on both,
 * each through the function that really carries it.
 *
 * This test does NOT touch Postgres, but it lives in the `node` vitest project
 * whose globalSetup needs POSTGRES_TEST_URL_BASE; run the suite with that set.
 */
import { describe, it, expect, afterAll } from 'vitest'
import * as https from 'node:https'
import type { IncomingMessage, RequestListener } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { buildGuardedDispatcher, buildGuardedTransport, type GuardedTransportOptions } from './ssrf'

// TEST-ONLY widened type: adds allowLoopbackForTest so test fixtures can bypass
// the SSRF guard on loopback. This field is intentionally absent from the
// production GuardedTransportOptions to prevent prod callers from setting it.
type TestTransportOptions = GuardedTransportOptions & { allowLoopbackForTest?: boolean }

interface Answer { status: number; text: string }

const viaAgent = (url: string, agent: https.Agent): Promise<Answer> => new Promise((resolve, reject) => {
  https.get(url, { agent }, (res: IncomingMessage) => {
    let text = ''
    res.on('data', c => { text += c })
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
  }).on('error', reject)
})

const viaDispatcher = async (url: string, dispatcher: Dispatcher): Promise<Answer> => {
  try {
    const res = await undiciFetch(url, { dispatcher })
    return { status: res.status, text: await res.text() }
  } catch (e) {
    // undici reports every failed dial as `TypeError: fetch failed`, the reason as its cause.
    throw (e as Error).cause ?? e
  }
}

const TRANSPORTS = [
  {
    name: 'https.Agent',
    guarded: (url: string, opts: TestTransportOptions) => viaAgent(url, buildGuardedTransport(opts).agent as https.Agent),
    unguarded: (url: string, ca: string) => viaAgent(url, new https.Agent({ ca })),
  },
  {
    name: 'undici Dispatcher',
    guarded: (url: string, opts: TestTransportOptions) => viaDispatcher(url, buildGuardedDispatcher(opts)),
    unguarded: (url: string, ca: string) => viaDispatcher(url, new Agent({ connect: { ca } })),
  },
]

// Generate a throwaway self-signed CA/cert (real PEM) with an IP:127.0.0.1 SAN
// so TLS verification can succeed when we dial the loopback fixture server.
function makeSelfSignedPem(san = 'IP:127.0.0.1'): { caPem: string; certPem: string; keyPem: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'k8s-tls-'))
  const keyFile = path.join(dir, 'tls.key')
  const certFile = path.join(dir, 'tls.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2',
    '-subj', '/CN=k8s-transport-test',
    '-addext', `subjectAltName=${san}`,
  ], { stdio: 'ignore' })
  const certPem = readFileSync(certFile, 'utf8')
  const keyPem = readFileSync(keyFile, 'utf8')
  // Self-signed: the cert IS its own CA.
  return { caPem: certPem, certPem, keyPem, dir }
}

const cleanups: Array<() => void> = []
afterAll(() => cleanups.forEach((c) => c()))

/** A real HTTPS server on loopback, with the count of the connections it saw. */
async function serve(answer: RequestListener = (_req, res) => { res.end('verified') }, san?: string) {
  const { caPem, certPem, keyPem, dir } = makeSelfSignedPem(san)
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let connections = 0
  const server = https.createServer({ key: keyPem, cert: certPem }, answer)
  server.on('connection', () => { connections++ })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  return { caPem, port: (server.address() as { port: number }).port, connections: () => connections }
}

describe.each(TRANSPORTS)('guarded transport (real dial): $name', ({ guarded, unguarded }) => {
  it('refuses to dial a blocked literal IP (fail closed)', async () => {
    const { caPem, port, connections } = await serve()
    // Sanity: the server is genuinely reachable, so WITHOUT the guard this dial
    // succeeds. That makes the rejection below attributable to the guard.
    expect((await unguarded(`https://127.0.0.1:${port}/version`, caPem)).status).toBe(200)
    expect(connections()).toBe(1)

    // insecure:true isolates the SSRF check from TLS: what fails is the guard.
    await expect(guarded(`https://127.0.0.1:${port}/version`, { insecure: true })).rejects.toThrow(/SSRF guard.*blocked IP 127\.0\.0\.1/)
    expect(connections()).toBe(1) // not even a TCP connection
  })

  it('refuses a blocked IPv6 literal, IPv4 written inside included', async () => {
    for (const host of ['[::1]', '[::ffff:127.0.0.1]', '[fe80::1]']) {
      await expect(guarded(`https://${host}:6443/version`, { insecure: true }), host).rejects.toThrow(/SSRF guard.*blocked IP/)
    }
  })

  it('refuses a HOSTNAME that resolves to a blocked IP (lookup-path guard)', async () => {
    // localhost resolves to a loopback address via the local resolver (no
    // external DNS needed). This exercises the `lookup` chokepoint, which fires
    // for hostnames (vs the check that fires for literal IPs).
    const { port, connections } = await serve()
    await expect(guarded(`https://localhost:${port}/version`, { insecure: true })).rejects.toThrow(/SSRF guard.*localhost -> blocked IP/)
    expect(connections()).toBe(0)
  })

  it('refuses what the caller blocks on top, by name and by literal IP', async () => {
    const { port, connections } = await serve()
    const opts = { insecure: true, allowLoopbackForTest: true, blockAlso: (ip: string) => ip === '127.0.0.1' }
    await expect(guarded(`https://127.0.0.1:${port}/`, opts)).rejects.toThrow(/SSRF guard/)
    await expect(guarded(`https://localhost:${port}/`, opts)).rejects.toThrow(/SSRF guard/)
    expect(connections()).toBe(0)
  })

  it('refuses another host or port than the pinned one', async () => {
    const { port, connections } = await serve()
    const pin = { host: '127.0.0.1', port }
    const opts = { insecure: true, allowLoopbackForTest: true, pin }
    expect((await guarded(`https://127.0.0.1:${port}/`, opts)).status).toBe(200)
    await expect(guarded(`https://localhost:${port}/`, opts)).rejects.toThrow(/another server/)
    await expect(guarded('https://127.0.0.1/', opts)).rejects.toThrow(/another server/) // the default port
    expect(connections()).toBe(1)
  })

  it('dials and TLS-verifies a permitted IP with a custom CA', async () => {
    // 127.0.0.1 is normally blocked; allowLoopbackForTest is a TEST-ONLY override
    // that bypasses the IP guard for the fixture host WITHOUT weakening the
    // production policy. It proves the TLS path, not the policy.
    const { caPem, port } = await serve()
    const url = `https://127.0.0.1:${port}/version`

    // (a) Correct CA -> TLS verifies -> 200.
    expect(await guarded(url, { caData: caPem, allowLoopbackForTest: true })).toEqual({ status: 200, text: 'verified' })

    // (b) Wrong CA (a different self-signed cert) -> TLS verification fails.
    const { caPem: wrongCa, dir: wrongDir } = makeSelfSignedPem()
    cleanups.push(() => rmSync(wrongDir, { recursive: true, force: true }))
    await expect(guarded(url, { caData: wrongCa, allowLoopbackForTest: true })).rejects.toThrow(/certificate/)

    // (c) No CA at all -> default trust store does not know our self-signed cert
    //     -> rejectUnauthorized is effectively true by default -> rejected.
    await expect(guarded(url, { allowLoopbackForTest: true })).rejects.toThrow(/certificate/)
  })

  it('verifies the certificate against serverName, for an IP and for a hostname', async () => {
    const sni: unknown[] = []
    const { caPem, port } = await serve((req, res) => { sni.push((req.socket as TLSSocket).servername); res.end('ok') }, 'DNS:kube.internal')
    const opts = { caData: caPem, allowLoopbackForTest: true }
    for (const host of ['127.0.0.1', 'localhost']) {
      await expect(guarded(`https://${host}:${port}/`, opts), host).rejects.toThrow(/altnames/)
      expect((await guarded(`https://${host}:${port}/`, { ...opts, serverName: 'kube.internal' })).status, host).toBe(200)
    }
    expect(sni).toEqual(['kube.internal', 'kube.internal'])
  })
})

describe('guarded dispatcher: what `fetch` does by itself', () => {
  it('does not follow a redirect off its cluster, nor one that drops TLS', async () => {
    const target = await serve()
    let to = ''
    const { port, connections } = await serve((_req, res) => { res.writeHead(302, { Location: to }); res.end() })
    const opts = { insecure: true, allowLoopbackForTest: true, pin: { host: '127.0.0.1', port } }
    const go = () => viaDispatcher(`https://127.0.0.1:${port}/`, buildGuardedDispatcher(opts as TestTransportOptions))
    to = `https://127.0.0.1:${target.port}/`
    await expect(go()).rejects.toThrow(/another server/)
    to = 'https://169.254.169.254/latest/meta-data'
    await expect(go()).rejects.toThrow(/another server/)
    to = `http://127.0.0.1:${port}/`
    await expect(go()).rejects.toThrow(/without TLS/)
    expect(target.connections()).toBe(0)
    expect(connections()).toBe(3) // the three first requests, no second dial
  })

  it('refuses a redirect to a blocked IP even without a pin', async () => {
    const { port } = await serve((_req, res) => { res.writeHead(302, { Location: 'https://169.254.169.254/' }); res.end() })
    // Loopback is let through for the first dial only.
    const dispatcher = buildGuardedDispatcher({ insecure: true, allowLoopbackForTest: true, blockAlso: (ip: string) => ip.startsWith('169.254.') } as TestTransportOptions)
    await expect(viaDispatcher(`https://127.0.0.1:${port}/`, dispatcher)).rejects.toThrow(/SSRF guard.*blocked IP 169\.254\.169\.254/)
  })

  it('refuses an answer that takes too much once decoded', async () => {
    const { port } = await serve((_req, res) => { res.setHeader('content-encoding', 'gzip'); res.end(gzipSync(Buffer.alloc(65 << 20, 0x20))) })
    const opts = { insecure: true, allowLoopbackForTest: true, pin: { host: '127.0.0.1', port } }
    await expect(viaDispatcher(`https://127.0.0.1:${port}/`, buildGuardedDispatcher(opts as TestTransportOptions))).rejects.toThrow(/larger than 64 MiB/)
  })

  it('offers HTTP/1.1 only', async () => {
    let offered: string[] = []
    const { certPem, keyPem, dir } = makeSelfSignedPem()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const server = https.createServer({
      key: keyPem, cert: certPem,
      ALPNCallback: ({ protocols }: { protocols: string[] }) => { offered = protocols; return 'http/1.1' },
    } as https.ServerOptions, (_req, res) => { res.end('ok') })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => server.close())
    const { port } = server.address() as { port: number }
    await viaDispatcher(`https://127.0.0.1:${port}/`, buildGuardedDispatcher({ insecure: true, allowLoopbackForTest: true } as TestTransportOptions))
    expect(offered).toEqual(['http/1.1'])
  })
})
