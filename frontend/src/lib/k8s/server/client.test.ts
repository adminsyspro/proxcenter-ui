import { describe, it, expect, afterAll } from 'vitest'
import * as https from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { PassThrough } from 'node:stream'
import { Attach, CoreV1Api, Exec, Health, KubeConfig, KubernetesObjectApi, Log, Metrics, PortForward, Watch } from '@kubernetes/client-node'
import { parse as parseYaml } from 'yaml'
import { splitCertKeyPem, buildKubeClient, buildKubeconfigYaml, invalidateClusterClients, hasTransportSeams, injectGuardedTransports } from './client'
import { sanitizeKubeconfig } from '../kubeconfig'
import type { SanitizedCredential } from '../types'

const CERT = '-----BEGIN CERTIFICATE-----\nMIIcert\nline2\n-----END CERTIFICATE-----'
const KEY = '-----BEGIN EC PRIVATE KEY-----\nMIIkey\nline2\n-----END EC PRIVATE KEY-----'

describe('splitCertKeyPem', () => {
  it('separates multi-line cert and key blocks', () => {
    const { certPem, keyPem } = splitCertKeyPem(CERT + '\n' + KEY)
    expect(certPem).toContain('BEGIN CERTIFICATE')
    expect(certPem).toContain('line2')
    expect(certPem).not.toContain('PRIVATE KEY')
    expect(keyPem).toContain('EC PRIVATE KEY')
    expect(keyPem).toContain('line2')
  })
})

describe('buildKubeconfigYaml', () => {
  it('round-trips a client-cert credential back through sanitizeKubeconfig', () => {
    const cred: SanitizedCredential = {
      apiServerUrl: 'https://10.0.0.10:6443',
      caDataPem: '-----BEGIN CERTIFICATE-----\nMIIca\n-----END CERTIFICATE-----',
      insecureSkipTlsVerify: false,
      credentialType: 'client_cert',
      credential: `${CERT}\n${KEY}`,
      contextName: 'my-cluster',
    }
    const back = sanitizeKubeconfig(buildKubeconfigYaml(cred), 'my-cluster')
    expect(back.ok).toBe(true)
    expect(back.value).toMatchObject({
      apiServerUrl: 'https://10.0.0.10:6443',
      credentialType: 'client_cert',
      contextName: 'my-cluster',
    })
    // CA and cert/key survived the base64 round-trip intact.
    expect(back.value!.caDataPem).toContain('BEGIN CERTIFICATE')
    expect(back.value!.credential).toContain('BEGIN CERTIFICATE')
    expect(back.value!.credential).toContain('EC PRIVATE KEY')
  })

  it('emits a single token-user context with current-context set', () => {
    const cred: SanitizedCredential = {
      apiServerUrl: 'https://api.example:6443',
      insecureSkipTlsVerify: false,
      credentialType: 'token',
      credential: 's3cr3t-token',
      contextName: 'tok-ctx',
    }
    const doc: any = parseYaml(buildKubeconfigYaml(cred))
    expect(doc.kind).toBe('Config')
    expect(doc['current-context']).toBe('tok-ctx')
    expect(doc.clusters).toHaveLength(1)
    expect(doc.clusters[0].cluster.server).toBe('https://api.example:6443')
    expect(doc.users[0].user.token).toBe('s3cr3t-token')
    expect(doc.contexts[0].context.cluster).toBe('tok-ctx')
    expect(doc.contexts[0].context.user).toBe('tok-ctx-user')
  })

  it('sets insecure-skip-tls-verify and omits the CA for an insecure credential', () => {
    const cred: SanitizedCredential = {
      apiServerUrl: 'https://api.example:6443',
      insecureSkipTlsVerify: true,
      credentialType: 'token',
      credential: 't',
      contextName: 'c',
    }
    const cluster: any = parseYaml(buildKubeconfigYaml(cred)).clusters[0].cluster
    expect(cluster['insecure-skip-tls-verify']).toBe(true)
    expect(cluster['certificate-authority-data']).toBeUndefined()
  })
})

describe('buildKubeClient', () => {
  it('rejects a non-https server (SSRF url guard)', () => {
    const r = buildKubeClient({ clusterId: 'c1', credentialVersion: 1, server: 'http://x', cred: { type: 'token', value: 't' } })
    expect(r.ok).toBe(false)
  })
  it('builds and caches per credentialVersion', () => {
    const a = buildKubeClient({ clusterId: 'c1', credentialVersion: 1, server: 'https://k.example:6443', cred: { type: 'token', value: 't' } })
    const b = buildKubeClient({ clusterId: 'c1', credentialVersion: 1, server: 'https://k.example:6443', cred: { type: 'token', value: 't' } })
    expect(a.ok && b.ok).toBe(true)
    expect(a.api).toBe(b.api) // same cached instance
  })
  it('invalidation drops all versions for a cluster', () => {
    buildKubeClient({ clusterId: 'c1', credentialVersion: 1, server: 'https://k.example:6443', cred: { type: 'token', value: 't' } })
    invalidateClusterClients('c1')
    const c = buildKubeClient({ clusterId: 'c1', credentialVersion: 1, server: 'https://k.example:6443', cred: { type: 'token', value: 't' } })
    expect(c.ok).toBe(true) // rebuilt, no throw
  })
})

describe('buildKubeClient - skipCache', () => {
  it('skipCache:true returns distinct api instances and does not populate the cache', () => {
    const key = '_validate'
    // Ensure no leftover entry from a prior run.
    invalidateClusterClients(key)

    const a = buildKubeClient({ clusterId: key, credentialVersion: 0, server: 'https://a.example:6443', cred: { type: 'token', value: 'token-a' }, skipCache: true })
    const b = buildKubeClient({ clusterId: key, credentialVersion: 0, server: 'https://b.example:6443', cred: { type: 'token', value: 'token-b' }, skipCache: true })

    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    // Two different inputs must produce distinct api instances - no cache collision.
    expect(a.api).not.toBe(b.api)

    // Nothing should have been stored: a non-skipCache call now must build fresh.
    const c = buildKubeClient({ clusterId: key, credentialVersion: 0, server: 'https://a.example:6443', cred: { type: 'token', value: 'token-a' }, skipCache: false })
    expect(c.ok).toBe(true)
    // c was built fresh (cache was empty), so it is distinct from both a and b.
    expect(c.api).not.toBe(a.api)
    expect(c.api).not.toBe(b.api)

    // Clean up the entry written by c.
    invalidateClusterClients(key)
  })
})

// ---------------------------------------------------------------------------
// Fail closed when the private seams are absent, or no longer used
// ---------------------------------------------------------------------------

describe('hasTransportSeams', () => {
  const seam = () => null
  it('returns true for an object with both functions', () => {
    expect(hasTransportSeams({ createAgent: seam, createDispatcher: seam })).toBe(true)
  })
  it.each([
    ['nothing', {}], ['null', null], ['createAgent alone', { createAgent: seam }], ['createDispatcher alone', { createDispatcher: seam }],
    ['a createAgent that is not a function', { createAgent: 'x', createDispatcher: seam }], ['a createDispatcher that is not a function', { createAgent: seam, createDispatcher: 'x' }],
  ])('returns false with %s', (_label, kc) => {
    expect(hasTransportSeams(kc)).toBe(false)
  })
})

describe('buildKubeClient - fail-closed when a transport seam is absent', () => {
  it.each(['createAgent', 'createDispatcher'])('returns { ok: false } when KubeConfig has no %s method', name => {
    // Simulate a future @kubernetes/client-node upgrade that removes the
    // private seam: delete it from the prototype, then restore it.
    const proto = KubeConfig.prototype as any
    const original = proto[name]
    delete proto[name]
    try {
      const r = buildKubeClient({ clusterId: 'seam-test', credentialVersion: 1, server: 'https://k.example:6443', cred: { type: 'token', value: 't' } })
      expect(r.ok).toBe(false)
      expect(r.error).toBe('k8s client transport seam unavailable')
    } finally {
      proto[name] = original
    }
  })
})

describe('injectGuardedTransports - a seam that exists but is no longer used', () => {
  // 1.x -> 2.x did just that to createAgent: kept, and off the path of the API calls.
  const transports = { agent: { mine: 'agent' }, dispatcher: { mine: 'dispatcher' } } as any
  const kubeConfig = () => {
    const kc = new KubeConfig()
    kc.loadFromClusterAndUser({ name: 'c', server: 'https://k.example:6443', skipTLSVerify: false }, { name: 'u', token: 't' })
    return kc
  }
  const context = () => {
    let dispatcher: unknown
    return { setHeaderParam: () => {}, setDispatcher: (d: unknown) => { dispatcher = d }, getDispatcher: () => dispatcher } as any
  }

  it('hands both guarded transports out', async () => {
    const kc = kubeConfig()
    expect(injectGuardedTransports(kc, transports)).toBe(true)
    const ctx = context()
    await kc.applySecurityAuthentication(ctx)
    expect(ctx.getDispatcher()).toBe(transports.dispatcher)
    const opts: any = {}
    await kc.applyToHTTPSOptions(opts)
    expect(opts.agent).toBe(transports.agent)
  })

  it('refuses a request the library gave another transport, or none', async () => {
    const kc = kubeConfig()
    injectGuardedTransports(kc, transports)
    Object.assign(kc, { createDispatcher: () => undefined, createAgent: () => new https.Agent() })
    await expect(kc.applySecurityAuthentication(context())).rejects.toThrow(/SSRF guard/)
    await expect(kc.applyToHTTPSOptions({} as any)).rejects.toThrow(/SSRF guard/)
  })
})

// ---------------------------------------------------------------------------
// HARD GATE: prove the guarded transports are actually used by the
// @kubernetes/client-node clients (not just constructed). Build a client whose
// server IS a blocked IP, go through every way out the library has, and assert
// the call FAILS CLOSED without a single connection reaching the server.
// ---------------------------------------------------------------------------

function makeSelfSignedPem(): { caPem: string; certPem: string; keyPem: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'k8s-client-gate-'))
  const keyFile = path.join(dir, 'tls.key')
  const certFile = path.join(dir, 'tls.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2',
    '-subj', '/CN=k8s-client-gate-test',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' })
  const certPem = readFileSync(certFile, 'utf8')
  const keyPem = readFileSync(keyFile, 'utf8')
  return { caPem: certPem, certPem, keyPem, dir }
}

describe('buildKubeClient - fail-closed gate (guard is in the API client request path)', () => {
  const cleanups: Array<() => void> = []
  afterAll(() => cleanups.forEach((c) => c()))

  /** A real HTTPS server on loopback, that answers and accepts WebSockets' TCP. */
  async function blockedServer() {
    const { keyPem, certPem, dir } = makeSelfSignedPem()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    let connections = 0
    const server = https.createServer({ key: keyPem, cert: certPem }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ kind: 'APIVersions' }))
    })
    server.on('connection', () => { connections++ })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => server.close())
    return { certPem, port: (server.address() as { port: number }).port, connections: () => connections }
  }

  /** The message of an error and of all its causes; a WebSocket reports an ErrorEvent. */
  const reasons = (e: any): string => {
    const out: string[] = []
    for (let cur = e?.error ?? e; cur; cur = cur.cause) out.push(String(cur.message ?? cur))
    return out.join(' <- ')
  }
  const rejected = (p: Promise<unknown>) => p.then(() => 'NOT REFUSED', reasons)
  const out = () => new PassThrough()

  const REFUSED = /SSRF guard.*blocked IP 127\.0\.0\.1/
  const WAYS_OUT: [string, (kc: KubeConfig, api: CoreV1Api) => Promise<string>, RegExp?][] = [
    ['generated API client', (_kc, api) => rejected(api.listNode())],
    ['KubernetesObjectApi', kc => rejected(KubernetesObjectApi.makeApiClient(kc).read({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c', namespace: 'n' } }))],
    ['Metrics', kc => rejected(new Metrics(kc).getNodeMetrics())],
    // Log swallows the reason of a failed request: the count of connections is what tells.
    ['Log', kc => rejected(new Log(kc).log('n', 'p', 'c', out())), /Error occurred in log request/],
    ['Health', kc => rejected(new Health(kc).readyz({}))],
    ['Watch', kc => new Promise(resolve => { new Watch(kc).watch('/api/v1/pods', {}, () => {}, err => resolve(reasons(err))) })],
    ['Exec', kc => rejected(new Exec(kc).exec('n', 'p', 'c', 'ls', out(), out(), null, false))],
    ['Attach', kc => rejected(new Attach(kc).attach('n', 'p', 'c', out(), out(), null, false))],
    ['PortForward', kc => rejected(new PortForward(kc, true).portForward('n', 'p', [80], out(), null, new PassThrough()))],
    ['https with applyToHTTPSOptions', async kc => {
      const opts: https.RequestOptions = {}
      await kc.applyToHTTPSOptions(opts)
      return rejected(new Promise((resolve, reject) => { https.get(`${kc.getCurrentCluster()!.server}/api`, opts, resolve).on('error', reject) }))
    }],
  ]

  it.each(WAYS_OUT)('%s: a blocked literal-IP server is refused before any connection', async (_name, call, refused = REFUSED) => {
    const { certPem, port, connections } = await blockedServer()
    // Sanity: the server is reachable without the guard, so it is the guard (not
    // a TLS mismatch or a down server) that causes the refusal below.
    const status = await new Promise((resolve, reject) => {
      https.get(`https://127.0.0.1:${port}/api`, { agent: new https.Agent({ ca: certPem }) }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject)
    })
    expect(status).toBe(200)

    // insecure:true isolates the SSRF check from TLS.
    const built = buildKubeClient({
      clusterId: 'gate-test', credentialVersion: 99, server: `https://127.0.0.1:${port}`,
      cred: { type: 'token', value: 'test-token' }, insecure: true, skipCache: true,
    })
    expect(built.ok).toBe(true)
    expect(await call(built.kc!, built.makeApiClient!(CoreV1Api))).toMatch(refused)
    expect(connections()).toBe(1) // the sanity one
  })

  it('a hostname that resolves to a blocked IP is refused too', async () => {
    const { port, connections } = await blockedServer()
    const built = buildKubeClient({ clusterId: 'gate-dns', credentialVersion: 1, server: `https://localhost:${port}`, cred: { type: 'token', value: 't' }, insecure: true, skipCache: true })
    expect(await rejected(built.api!.listNode())).toMatch(/SSRF guard.*localhost -> blocked IP/)
    expect(connections()).toBe(0)
  })
})
