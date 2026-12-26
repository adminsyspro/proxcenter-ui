// TRANSPORT BACKEND NOTE
//
// @kubernetes/client-node 2.x sends through two transports, and the guard has
// to sit on both:
//   - UNDICI `fetch` with a Dispatcher: the generated API clients,
//     KubernetesObjectApi, Metrics, Watch, Log and Health. A Node https.Agent
//     is ignored there, and a request without a dispatcher goes out through
//     the process-wide one, which has no guard. -> buildGuardedDispatcher
//   - Node `https` with an https.Agent: whatever goes through
//     KubeConfig.applyToHTTPSOptions (serviceProxy.ts, nodeProbe.ts, and the
//     library's own WebSocket handler for exec, attach and port-forward), plus
//     our own `ws` and `https` callers. -> buildGuardedTransport
//
// Both apply one policy, on the real dial:
//   - a `lookup` that resolves the host, rejects blocked IPs, and hands back
//     the addresses it validated (fires for HOSTNAME targets), and
//   - a check of the target before the socket is made (dialRefusal), because
//     node bypasses `lookup` entirely when the host is already an IP (a very
//     common k8s API server form, e.g. https://10.0.0.1:6443).
//
// RE-VERIFY ON UPGRADE: that no other transport appeared, and that the seams
// client.ts overrides (createAgent, createDispatcher) are still the ones the
// requests go through. 1.x -> 2.x kept createAgent while moving the API calls
// off it: a seam that still exists proves nothing by itself, which is why
// client.ts also checks what each request was handed.
//
// ENCODING: both builders take caData/certData/keyData as RAW PEM and hand
// them straight to Node TLS. The client's own KubeConfig loader
// (bufferFromFileOrString) decodes Cluster.caData / User.certData /
// User.keyData as BASE64, so anything fed through KubeConfig.loadFromOptions
// must be base64, not raw PEM.

import { limitAnswers } from './answerBudget'
import * as http from 'node:http'
import * as https from 'node:https'
import * as dns from 'node:dns'
import * as net from 'node:net'
import { Agent, buildConnector, type Dispatcher } from 'undici'

// --- SSRF IP policy -----------------------------------------------------------

/** The eight 16-bit groups of an IPv6 address, `::` and a dotted tail expanded; null when it is not one. */
function v6Groups(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null
  let text = ip.toLowerCase()
  // A dotted IPv4 tail is two groups.
  const cut = text.lastIndexOf(':')
  const tailV4 = text.slice(cut + 1)
  if (net.isIP(tailV4) === 4) {
    const [a, b, c, d] = tailV4.split('.').map(Number)
    text = `${text.slice(0, cut + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::')
  const left = head ? head.split(':') : []
  const right = tail !== undefined && tail !== '' ? tail.split(':') : []
  const fill = tail === undefined ? 0 : 8 - left.length - right.length
  if (fill < 0) return null
  const groups = [...left, ...new Array<string>(fill).fill('0'), ...right].map(g => Number.parseInt(g, 16))
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}

/**
 * The IPv4 address an IPv6 one carries, in any spelling: IPv4-mapped
 * (::ffff:0:0/96, how a dual-stack socket dials IPv4), IPv4-compatible
 * (::/96) and NAT64 (64:ff9b::/96). `new URL('https://[::ffff:127.0.0.1]')`
 * gives its host back as ::ffff:7f00:1: the dotted form alone is not enough.
 */
function embeddedV4(ip: string): string | null {
  const g = v6Groups(ip)
  if (!g) return null
  const zeros = (n: number) => g.slice(0, n).every(x => x === 0)
  const mapped = zeros(5) && g[5] === 0xffff
  const compatible = zeros(6) && (g[6] !== 0 || g[7] > 1)
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)
  return mapped || compatible || nat64 ? `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}` : null
}

// normalizeIp: an IPv4-mapped IPv6 address (::ffff:a.b.c.d, ::ffff:7f00:1)
// becomes the IPv4 address it is, so the v4 checks apply; other IPv6 is
// lowercased. IPv4 passes through unchanged.
export function normalizeIp(ip: string): string {
  const g = v6Groups(ip)
  if (g && g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return embeddedV4(ip)!
  return ip.toLowerCase()
}

function v4Octets(ip: string): number[] | null {
  if (net.isIP(ip) !== 4) return null
  const p = ip.split('.').map(Number)
  return p.length === 4 && p.every(n => n >= 0 && n <= 255) ? p : null
}

function inRange(o: number[], prefix: number[], bits: number): boolean {
  const v = (o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]
  const n = (prefix[0] << 24) | (prefix[1] << 16) | (prefix[2] << 8) | prefix[3]
  const mask = bits === 0 ? 0 : (~0 << (32 - bits))
  return (v & mask) === (n & mask)
}

// isBlockedIp: returns true for IPs that must NOT be dialed.
// Policy: ALLOW RFC1918 (10/8, 172.16/12, 192.168/16), IPv6 ULA (fc00::/7),
// public IPs. BLOCK loopback, link-local, multicast, unspecified, broadcast,
// and special ranges listed in the task spec.
// Always call with normalizeIp() output (or pass raw; this function normalizes
// internally via normalizeIp to be safe either way).
export function isBlockedIp(raw: string): boolean {
  const ip = normalizeIp(raw)
  const o = v4Octets(ip)
  if (o) {
    const blocked: [number[], number][] = [
      [[0,   0,   0,   0], 8],   // 0.0.0.0/8
      [[127, 0,   0,   0], 8],   // 127.0.0.0/8 loopback
      [[169, 254, 0,   0], 16],  // 169.254.0.0/16 link-local
      [[224, 0,   0,   0], 4],   // 224.0.0.0/4 multicast
      [[100, 64,  0,   0], 10],  // 100.64.0.0/10 carrier-grade NAT
      [[198, 18,  0,   0], 15],  // 198.18.0.0/15 benchmarking
      [[192, 0,   2,   0], 24],  // 192.0.2.0/24 TEST-NET-1
      [[198, 51,  100, 0], 24],  // 198.51.100.0/24 TEST-NET-2
      [[203, 0,   113, 0], 24],  // 203.0.113.0/24 TEST-NET-3
      [[255, 255, 255, 255], 32],// 255.255.255.255 broadcast
    ]
    return blocked.some(([n, b]) => inRange(o, n, b))
  }
  if (net.isIP(ip) === 6) {
    // An IPv4 address carried inside (IPv4-compatible, NAT64): judged as that address.
    const inner = embeddedV4(ip)
    if (inner) return isBlockedIp(inner)
    // Unspecified (::) and loopback (::1)
    const groups = v6Groups(ip)
    if (!groups || groups.every(x => x === 0) || (groups.slice(0, 7).every(x => x === 0) && groups[7] === 1)) return true
    if (ip === '::' || ip === '::1') return true
    // Multicast: ff00::/8
    if (ip.startsWith('ff')) return true
    // Link-local: fe80::/10 (fe80 through febf).
    // Check: first hextet bytes are 0xfe and (secondByte & 0xc0) === 0x80.
    const firstHextet = ip.split(':')[0]
    if (firstHextet.length >= 2) {
      const firstByte = Number.parseInt(firstHextet.slice(0, 2), 16)
      const secondByte = Number.parseInt(firstHextet.slice(2).padStart(2, '0'), 16)
      if (firstByte === 0xfe && (secondByte & 0xc0) === 0x80) return true
    }
    // fc00::/7 (ULA: fc00 through fdff) is ALLOWED; global unicast allowed.
    return false
  }
  // Unparseable: fail closed.
  return true
}

// --- End SSRF IP policy -------------------------------------------------------

export interface GuardedTransportOptions {
  // Raw PEM (not base64). See ENCODING note above.
  caData?: string
  certData?: string
  keyData?: string
  serverName?: string
  // insecure: true disables TLS verification (rejectUnauthorized=false). When
  // omitted/false, TLS verification is on (rejectUnauthorized effectively true).
  insecure?: boolean
  // pin: the only host and port this transport may dial. The client library
  // follows the redirects a server answers, through this same agent: pinned
  // to its cluster's API server, a redirect to another host or port fails at
  // the dial instead of turning ProxCenter into a reader of internal services.
  pin?: { host: string; port: number }
  // blockAlso: addresses refused on top of the policy, by name and literal
  // alike (for a tenant: the provider's own infrastructure, see providerInfra).
  blockAlso?: (ip: string) => boolean
  // allowLoopbackForTest is intentionally absent from this production type.
  // Tests widen via: type TestTransportOptions = GuardedTransportOptions & { allowLoopbackForTest?: boolean }
}

export interface GuardedTransport {
  agent?: unknown
}

/** TEST-ONLY flag, read through a cast so that it does not appear on the production type. */
const loopbackAllowed = (opts: GuardedTransportOptions): boolean | undefined =>
  (opts as { allowLoopbackForTest?: boolean }).allowLoopbackForTest

/**
 * Why a target must not be dialed, or null. Runs before any socket is made:
 * node bypasses the `lookup` hook for literal IPs, so without this a blocked
 * literal IP (https://127.0.0.1:.../ or a metadata endpoint) would dial
 * straight through.
 */
function dialRefusal(opts: GuardedTransportOptions, target: { host?: string; port?: number | string | null }): string | null {
  const host = target.host ?? ''
  if (opts.pin && (host.toLowerCase() !== opts.pin.host.toLowerCase() || Number(target.port || 443) !== opts.pin.port)) {
    return 'SSRF guard: refusing to dial another server than the cluster\'s own'
  }
  if (net.isIP(host) !== 0 && ((!loopbackAllowed(opts) && isBlockedIp(normalizeIp(host))) || opts.blockAlso?.(normalizeIp(host)))) {
    return `SSRF guard: refusing to dial blocked IP ${host}`
  }
  return null
}

/** The guarded lookup and the TLS options both transports dial with. */
function guardedTlsOptions(opts: GuardedTransportOptions): https.AgentOptions {
  return {
    lookup: makeGuardedLookup(loopbackAllowed(opts), opts.blockAlso),
    // TLS verification is on; only insecure mode turns it off.
    rejectUnauthorized: !opts.insecure,
    ...(opts.caData ? { ca: opts.caData } : {}),
    ...(opts.certData ? { cert: opts.certData } : {}),
    ...(opts.keyData ? { key: opts.keyData } : {}),
    ...(opts.serverName ? { servername: opts.serverName } : {}),
  }
}

// Build the guarded DNS lookup both transports connect with.
// It resolves the host, blocks any resolved IP that the policy rejects, and
// pins the first allowed address so the TLS dial targets exactly what we
// validated. servername is still the original host, so SNI / cert verification
// remain correct.
function makeGuardedLookup(allowLoopbackForTest?: boolean, blockAlso?: (ip: string) => boolean): net.LookupFunction {
  return function guardedLookup(hostname, options, callback) {
    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0)
        return
      }
      const list = Array.isArray(addresses) ? addresses : []
      if (list.length === 0) {
        callback(new Error(`SSRF guard: ${hostname} did not resolve`), '', 0)
        return
      }
      for (const a of list) {
        if ((!allowLoopbackForTest && isBlockedIp(normalizeIp(a.address))) || blockAlso?.(normalizeIp(a.address))) {
          callback(
            new Error(`SSRF guard: refusing to dial ${hostname} -> blocked IP ${a.address}`),
            '',
            0,
          )
          return
        }
      }
      // Honor the caller's `all` flag. node calls this lookup with `all: true`
      // under autoSelectFamily (Happy Eyeballs, the default in Node >=18.13/20)
      // whenever the target is a HOSTNAME and no explicit family is set. In that
      // mode node expects the callback's second argument to be the FULL ARRAY of
      // { address, family } entries. Returning a single (address, family) triple
      // instead makes node treat the address STRING as if it were that array,
      // destructure `undefined` out of it, and throw ERR_INVALID_IP_ADDRESS
      // ("Invalid IP address: undefined") before any socket is opened. Literal-IP
      // servers (e.g. minikube at https://192.168.49.2:8443) skip lookup entirely
      // and dial via createConnection, which is why only hostname-addressed
      // clusters (Rancher proxy URLs, DNS names) hit this. Every entry in `list`
      // has already passed the block policy above, so returning all of them is safe.
      if ((options as dns.LookupOptions)?.all) {
        ;(callback as unknown as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(null, list)
        return
      }
      const chosen = list[0]
      callback(null, chosen.address, chosen.family)
    })
  }
}

export function buildGuardedTransport(opts: GuardedTransportOptions): GuardedTransport {
  const agent = new https.Agent(guardedTlsOptions(opts))

  // Validate, then delegate to the stock https.Agent connector so TLS options
  // (ca/cert/key/servername/rejectUnauthorized) still apply.
  const baseCreateConnection = (agent as any).createConnection?.bind(agent)
  ;(agent as any).createConnection = function guardedCreateConnection(
    options: any,
    cb: (err: Error | null, socket?: net.Socket) => void,
  ) {
    const refusal = dialRefusal(opts, { host: options?.host ?? options?.hostname, port: options?.port })
    if (refusal) {
      const err = new Error(refusal)
      if (typeof cb === 'function') {
        cb(err)
        return undefined
      }
      throw err
    }
    return baseCreateConnection(options, cb)
  }

  return { agent }
}

/**
 * The undici twin of buildGuardedTransport, for what the client library sends
 * through `fetch`: the same policy and TLS options, on undici's own dial.
 * undici wraps a refusal in `TypeError: fetch failed`; the guard's message is
 * its `cause`. Its answers count in the memory the clusters may take.
 */
export function buildGuardedDispatcher(opts: GuardedTransportOptions): Dispatcher {
  const connect = buildConnector({
    ...(guardedTlsOptions(opts) as buildConnector.BuildOptions),
    // undici 8 negotiates HTTP/2 through ALPN by default; the API servers were
    // only ever spoken to over HTTP/1.1 (see lib/http/insecure-fetch.ts).
    allowH2: false,
    // The client library's own value: 60s, undici's default, races with the
    // idle timeout of cloud load balancers.
    keepAliveInitialDelay: 30_000,
  })
  const agent = new Agent({
    allowH2: false,
    connect: (target, callback) => {
      const refusal = target.protocol === 'https:'
        ? dialRefusal(opts, { host: target.hostname.replace(/^\[|\]$/g, ''), port: target.port })
        // https.Agent refuses a redirect to http by itself; undici would follow it in the clear.
        : 'SSRF guard: refusing to dial without TLS'
      if (refusal) {
        queueMicrotask(() => callback(new Error(refusal), null))
        return
      }
      // undici names the URL's host here, which would win over the cluster's tls-server-name.
      connect(opts.serverName ? { ...target, servername: opts.serverName } : target, callback)
    },
  })
  return limitAnswers(agent, opts.pin ? `${opts.pin.host}:${opts.pin.port}` : 'an unnamed cluster')
}

/**
 * The plain-HTTP twin of buildGuardedTransport, for the few targets a user
 * may run without TLS (a lab S3 such as MinIO): the same guarded lookup for
 * hostnames and the same refusal of blocked literal IPs.
 */
export function buildGuardedHttpAgent(opts: { blockAlso?: (ip: string) => boolean } = {}): http.Agent {
  const agent = new http.Agent({ lookup: makeGuardedLookup(false, opts.blockAlso) })
  const baseCreateConnection = (agent as any).createConnection?.bind(agent)
  ;(agent as any).createConnection = function guardedCreateConnection(options: any, cb: (err: Error | null, socket?: net.Socket) => void) {
    const host: string = options?.host ?? options?.hostname ?? ''
    if (net.isIP(host) !== 0 && (isBlockedIp(normalizeIp(host)) || opts.blockAlso?.(normalizeIp(host)))) {
      const err = new Error(`SSRF guard: refusing to dial blocked IP ${host}`)
      if (typeof cb === 'function') {
        cb(err)
        return undefined
      }
      throw err
    }
    return baseCreateConnection(options, cb)
  }
  return agent
}

export function validateServerUrl(raw: string): { ok: boolean; error?: string } {
  let u: URL
  try { u = new URL(raw) } catch { return { ok: false, error: 'invalid server url' } }
  if (u.protocol !== 'https:') return { ok: false, error: 'server url must be https' }
  if (!u.hostname) return { ok: false, error: 'server url has no host' }
  return { ok: true }
}
