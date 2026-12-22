// TRANSPORT INJECTION SEAMS:
//
// @kubernetes/client-node 2.x asks the KubeConfig for its transport on every
// request, through two private methods:
//   - createDispatcher(cluster, options), called by applySecurityAuthentication,
//     gives the undici Dispatcher of everything sent with `fetch` (generated
//     API clients, KubernetesObjectApi, Metrics, Watch, Log, Health);
//   - createAgent(cluster, options), called by applyToHTTPSOptions, gives the
//     https.Agent of everything sent with `https` or `ws` (serviceProxy.ts,
//     nodeProbe.ts, the library's exec, attach and port-forward).
//
// We override both on the KubeConfig instance, right after construction: the
// options they are given are ignored (TLS creds are already baked into the
// guarded transports, see ssrf.ts) and the pre-built guarded transport comes
// back every time. So every request carries both the SSRF guard AND the
// cluster TLS options (ca/cert/key/rejectUnauthorized/servername).
//
// An override of a method the library no longer calls is silent, and a request
// without a dispatcher goes out unguarded through the process-wide one. So the
// two public entry points are wrapped too: a request that was not handed our
// own transport is refused before it leaves (injectGuardedTransports).
//
// ENCODING: KubeConfig.bufferFromFileOrString decodes caData/certData/keyData as
// BASE64, so anything fed via loadFromOptions must be base64-encoded PEM, not raw
// PEM. We only use caData/certData/keyData for KubeConfig user/cluster objects;
// the guarded transports receive raw PEM directly (no base64).
//
// CACHE: keyed "clusterId:credentialVersion", bounded to MAX_CACHE_SIZE entries,
// TTL of CACHE_TTL_MS. invalidateClusterClients(clusterId) removes every key
// whose prefix is "clusterId:".
//
// IMPERSONATION (buildImpersonatingKubeClient): a client that acts as someone
// else in the cluster is its own KubeConfig with its own transports, never the
// cached one, and those transports stamp the Impersonate-* headers on each
// request they are handed. The library cannot do it: `fetch` joins the values
// of a header with commas, while Kubernetes reads one Impersonate-Group line
// per group.

import type { Agent as HttpsAgent } from 'node:https'
import type { ClientRequest } from 'node:http'
import type { Dispatcher } from 'undici'
import { KubeConfig, CoreV1Api } from '@kubernetes/client-node'
import { stringify as stringifyYaml } from 'yaml'
import { validateServerUrl, buildGuardedDispatcher, buildGuardedTransport, type GuardedTransportOptions } from './ssrf'
import type { SanitizedCredential } from '../types'

type ApiConstructor<T> = new (...args: any[]) => T

export function splitCertKeyPem(combined: string): { certPem: string; keyPem: string } {
  const blocks = combined.match(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g) ?? []
  const certPem = blocks.filter(b => /BEGIN CERTIFICATE/.test(b)).join('\n')
  const keyPem = blocks.filter(b => /BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY/.test(b)).join('\n')
  return { certPem, keyPem }
}

/**
 * buildKubeconfigYaml reconstructs a minimal, self-contained kubeconfig YAML
 * from a stored SanitizedCredential, so a cluster's admin credential can be
 * re-exported from the UI at any time. It is the inverse of sanitizeKubeconfig:
 * the orchestrator holds a provisioned run's kubeconfig in memory only (lost on
 * restart) and an imported cluster never left us a file to hand back, but the
 * registry always keeps the sanitized credential, which is all a working
 * kubeconfig needs. Emits exactly one cluster, one user and one context, with
 * current-context set. caData/certData/keyData are base64-encoded PEM, the
 * encoding kubectl and @kubernetes/client-node both expect (see buildKubeClient
 * and the ENCODING note above).
 */
export function buildKubeconfigYaml(cred: SanitizedCredential): string {
  const ctx = cred.contextName || 'proxcenter'
  const userName = `${ctx}-user`

  const clusterEntry: Record<string, unknown> = { server: cred.apiServerUrl }
  if (cred.insecureSkipTlsVerify) {
    clusterEntry['insecure-skip-tls-verify'] = true
  } else if (cred.caDataPem) {
    clusterEntry['certificate-authority-data'] = Buffer.from(cred.caDataPem, 'utf8').toString('base64')
  }
  if (cred.tlsServerName) clusterEntry['tls-server-name'] = cred.tlsServerName

  const userEntry: Record<string, unknown> = {}
  if (cred.credentialType === 'token') {
    userEntry.token = cred.credential
  } else {
    const { certPem, keyPem } = splitCertKeyPem(cred.credential)
    userEntry['client-certificate-data'] = Buffer.from(certPem, 'utf8').toString('base64')
    userEntry['client-key-data'] = Buffer.from(keyPem, 'utf8').toString('base64')
  }

  return stringifyYaml({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name: ctx, cluster: clusterEntry }],
    users: [{ name: userName, user: userEntry }],
    contexts: [{ name: ctx, context: { cluster: ctx, user: userName } }],
    'current-context': ctx,
  }, { lineWidth: 0 }) // never fold the long base64 cert/key data onto multiple lines
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const MAX_CACHE_SIZE = 100
const CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

interface CacheEntry {
  makeApiClient: <T>(apiClass: ApiConstructor<T>) => T
  api: CoreV1Api
  kc: KubeConfig
  expiresAt: number
}

const _cache = new Map<string, CacheEntry>()

function evictExpired(): void {
  const now = Date.now()
  for (const [k, v] of _cache) {
    if (v.expiresAt <= now) _cache.delete(k)
  }
}

function evictOldest(): void {
  // Map iteration order is insertion order; evict the oldest entry.
  const firstKey = _cache.keys().next().value
  if (firstKey !== undefined) _cache.delete(firstKey)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// hasTransportSeams: returns true when the KubeConfig instance exposes the two
// private methods that we override to inject the guarded transports. Exported
// so the unit test can simulate a seam being absent without constructing a
// full KubeConfig. Re-verify after any @kubernetes/client-node upgrade.
export function hasTransportSeams(kc: unknown): boolean {
  const k = kc as { createAgent?: unknown; createDispatcher?: unknown } | null
  return typeof k?.createAgent === 'function' && typeof k.createDispatcher === 'function'
}

/** The two guarded transports of a cluster: what `https`/`ws` dials with, and what `fetch` does. */
interface GuardedTransports { agent: HttpsAgent; dispatcher: Dispatcher }

/**
 * Hands the guarded transports to a KubeConfig, and refuses any request that
 * would leave with another one. False when a seam is absent: nothing may then
 * be sent with this KubeConfig.
 */
export function injectGuardedTransports(kc: KubeConfig, { agent, dispatcher }: GuardedTransports): boolean {
  if (!hasTransportSeams(kc)) return false
  Object.assign(kc, { createAgent: () => agent, createDispatcher: () => dispatcher })

  const authenticate = kc.applySecurityAuthentication.bind(kc)
  kc.applySecurityAuthentication = async context => {
    await authenticate(context)
    if (context.getDispatcher() !== dispatcher) throw new Error('SSRF guard: request without the guarded transport')
  }
  const applyHttps = kc.applyToHTTPSOptions.bind(kc)
  kc.applyToHTTPSOptions = async opts => {
    await applyHttps(opts)
    if (opts.agent !== agent) throw new Error('SSRF guard: request without the guarded transport')
  }
  return true
}

export interface BuildKubeClientInput {
  clusterId: string
  credentialVersion: number
  server: string
  cred: { type: 'client_cert' | 'token'; value: string }
  caData?: string     // raw PEM (not base64)
  serverName?: string
  insecure?: boolean
  skipCache?: boolean
}

export interface BuildKubeClientResult {
  ok: boolean
  error?: string
  makeApiClient?: <T>(apiClass: ApiConstructor<T>) => T
  /** @deprecated use makeApiClient(CoreV1Api) - kept for back-compat */
  api?: CoreV1Api
  /** The guarded KubeConfig instance (transports already injected). Pass to Metrics. */
  kc?: KubeConfig
}

/** The host and port of an API server URL, as the transport dials them. */
function pinOf(server: string): { host: string; port: number } | null {
  try {
    const u = new URL(server)
    // URL keeps the brackets of an IPv6 literal; the socket is given the bare address.
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 443) }
  } catch {
    return null
  }
}

export function buildKubeClient(
  input: BuildKubeClientInput,
): BuildKubeClientResult {
  // 1. Validate server URL (must be https).
  const urlCheck = validateServerUrl(input.server)
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error }

  // 2. Cache lookup (skipped for ephemeral one-off clients like pre-save validation).
  const cacheKey = `${input.clusterId}:${input.credentialVersion}`
  if (!input.skipCache) {
    // Invariant: callers MUST bump credentialVersion whenever any connection field
    // (server, caData, serverName, insecure, or the credential) changes, or a
    // stale client will be served until TTL expires.
    evictExpired()
    const cached = _cache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return { ok: true, makeApiClient: cached.makeApiClient, api: cached.api, kc: cached.kc }
    }
  }

  const built = guardedKubeConfig(input)
  if (!built.ok || !built.makeApiClient || !built.api || !built.kc) return built

  // 7. Store in cache (bounded). Skip when caller requested a one-off client.
  if (!input.skipCache) {
    if (_cache.size >= MAX_CACHE_SIZE) evictOldest()
    _cache.set(cacheKey, { makeApiClient: built.makeApiClient, api: built.api, kc: built.kc, expiresAt: Date.now() + CACHE_TTL_MS })
  }

  return built
}

/**
 * The guarded KubeConfig of a cluster and its API factory, built anew (steps 3
 * to 6). `wrap` gets the transports before anything uses them and gives back
 * those to use, or refuses the client by returning a reason.
 */
function guardedKubeConfig(input: BuildKubeClientInput, wrap?: (transports: GuardedTransports) => GuardedTransports | string): BuildKubeClientResult {
  // 3. Build guarded transports (raw PEM, not base64).
  let certPem: string | undefined
  let keyPem: string | undefined
  if (input.cred.type === 'client_cert') {
    const split = splitCertKeyPem(input.cred.value)
    certPem = split.certPem
    keyPem = split.keyPem
  }

  const transportOpts: GuardedTransportOptions = {
    ...(input as any),   // pass through test-only flags (e.g. allowLoopbackForTest)
    caData: input.caData,
    certData: certPem,
    keyData: keyPem,
    serverName: input.serverName,
    insecure: input.insecure,
    // Only ever its own API server: a redirect it answers goes nowhere else.
    ...(pinOf(input.server) ? { pin: pinOf(input.server)! } : {}),
  }
  const guarded: GuardedTransports = {
    agent: buildGuardedTransport(transportOpts).agent as HttpsAgent,
    dispatcher: buildGuardedDispatcher(transportOpts),
  }
  const transports = wrap ? wrap(guarded) : guarded
  if (typeof transports === 'string') return { ok: false, error: transports }

  // 4. Build KubeConfig with in-memory credentials.
  //    caData/certData/keyData inside KubeConfig objects must be BASE64-encoded
  //    PEM (the library's bufferFromFileOrString decodes them as base64).
  const clusterObj: { name: string; server: string; skipTLSVerify?: boolean; caData?: string; tlsServerName?: string } = {
    name: 'proxcenter',
    server: input.server,
  }
  if (input.insecure) clusterObj.skipTLSVerify = true
  if (input.caData) clusterObj.caData = Buffer.from(input.caData).toString('base64')
  if (input.serverName) clusterObj.tlsServerName = input.serverName

  const userObj: { name: string; token?: string; certData?: string; keyData?: string } = {
    name: 'proxcenter-user',
  }
  if (input.cred.type === 'token') {
    userObj.token = input.cred.value
  } else if (certPem && keyPem) {
    userObj.certData = Buffer.from(certPem).toString('base64')
    userObj.keyData = Buffer.from(keyPem).toString('base64')
  }

  const kc = new KubeConfig()
  kc.loadFromOptions({
    clusters: [{ name: 'proxcenter', caData: clusterObj.caData, skipTLSVerify: clusterObj.skipTLSVerify, server: clusterObj.server, tlsServerName: clusterObj.tlsServerName }],
    users: [userObj],
    contexts: [{ name: 'proxcenter-ctx', cluster: 'proxcenter', user: 'proxcenter-user' }],
    currentContext: 'proxcenter-ctx',
  })

  // 5. Inject the guarded transports. Fail CLOSED if a seam is absent (e.g.
  //    after a library upgrade that renames or removes a private method): the
  //    library would otherwise build its own transport, with no SSRF hooks.
  if (!injectGuardedTransports(kc, transports)) {
    return { ok: false, error: 'k8s client transport seam unavailable' }
  }

  // 6. Build a factory so any API class shares the guarded KubeConfig.
  const makeApiClient = <T>(apiClass: ApiConstructor<T>): T =>
    kc.makeApiClient(apiClass as unknown as Parameters<typeof kc.makeApiClient>[0]) as T
  const api = makeApiClient(CoreV1Api)

  return { ok: true, makeApiClient, api, kc }
}

/** Who a client acts as in the cluster: Impersonate-User and one Impersonate-Group per group. */
export interface ImpersonatedIdentity { user: string; groups: string[] }

/** A header value Node sends as it is: printable ASCII, no line break to smuggle another header. */
const plainHeaderValue = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7e]+$/.test(v)

/**
 * A client that acts as `as` in the cluster: every request it sends carries
 * the Impersonate-User and Impersonate-Group headers, so Kubernetes applies
 * that user's rights and not those of ProxCenter's credential. Built anew for
 * each caller and never cached: the shared client of the cluster never
 * impersonates, and an impersonating one never serves somebody else.
 *
 * The headers are set where a request meets its transport, the one place every
 * request of this KubeConfig goes through: the dispatch of the undici
 * dispatcher, and addRequest of the https agent. There, a request whose
 * headers were already sent makes setHeader throw: it fails, it never leaves
 * under ProxCenter's own name. Fails closed when the seam is absent.
 */
export function buildImpersonatingKubeClient(input: BuildKubeClientInput, as: ImpersonatedIdentity): BuildKubeClientResult {
  const urlCheck = validateServerUrl(input.server)
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error }
  if (!plainHeaderValue(as?.user) || !Array.isArray(as.groups) || as.groups.length === 0 || !as.groups.every(plainHeaderValue)) {
    return { ok: false, error: 'k8s impersonation: invalid identity' }
  }
  const user = as.user
  const groups = [...as.groups]
  return guardedKubeConfig(input, ({ agent, dispatcher }) => {
    const addRequest = (agent as { addRequest?: unknown } | null)?.addRequest
    if (typeof addRequest !== 'function') return 'k8s client impersonation seam unavailable'
    ;(agent as unknown as { addRequest: unknown }).addRequest = function impersonatedAddRequest(this: unknown, req: ClientRequest, ...rest: unknown[]) {
      req.setHeader('Impersonate-User', user)
      req.setHeader('Impersonate-Group', groups)
      return addRequest.call(this, req, ...rest)
    }
    const impersonate: Dispatcher.DispatcherComposeInterceptor = dispatch => (opts, handler) =>
      dispatch({ ...opts, headers: impersonatedHeaders(opts.headers, user, groups) }, handler)
    return { agent, dispatcher: dispatcher.compose(impersonate) }
  })
}

/**
 * The headers `fetch` gives its dispatcher (a plain object) with the identity
 * set over any Impersonate-* it already had. An array value leaves as one line
 * per item. Any other shape throws: its Impersonate-* could not be told apart.
 */
function impersonatedHeaders(headers: Dispatcher.DispatchOptions['headers'], user: string, groups: string[]): Record<string, string | string[] | undefined> {
  if (headers && (Array.isArray(headers) || Symbol.iterator in headers)) throw new Error('k8s impersonation: unexpected headers')
  const own = Object.entries((headers ?? {}) as Record<string, string | string[] | undefined>).filter(([name]) => !/^impersonate-/i.test(name))
  return { ...Object.fromEntries(own), 'Impersonate-User': user, 'Impersonate-Group': groups }
}

export function invalidateClusterClients(clusterId: string): void {
  const prefix = `${clusterId}:`
  for (const k of _cache.keys()) {
    if (k.startsWith(prefix)) _cache.delete(k)
  }
}
