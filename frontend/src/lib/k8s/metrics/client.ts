// Prometheus for the metrics tab: the source configured for the cluster, else
// the cluster's own Prometheus found by its labels (one outside istio-system
// preferred, and only one that collects the containers' metrics). A Service
// of the cluster is asked through the API server's service proxy with the
// stored kubeconfig; an external Prometheus over HTTPS with its token. Only a
// parsed Prometheus answer ever leaves this module, never a raw body.
import type https from 'node:https'
import { CoreV1Api, type KubeConfig } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { proxyGetJson, ProxyError, type ProxyTarget } from '@/lib/k8s/server/serviceProxy'
import { clusterName } from '@/lib/k8s/server/answerBudget'
import { heldBytes } from '@/lib/k8s/server/jsonValues'
import { PROMETHEUS_SELECTORS, outsideProjects, prometheusTarget, withDeadline } from '@/lib/k8s/server/integrations'
import { registryAgent, registryRequest, RegistryError } from '@/lib/k8s/registries/http'
import type { MetricsSourceRow } from './sourceRepo'
import { hasCadvisor, type Range } from './promql'

export type MetricsError = 'no_prometheus' | 'no_cadvisor' | 'unreachable' | 'forbidden' | 'timeout' | 'bad_answer' | 'config' | 'tls' | 'blocked' | 'too_large'

export type Source =
  | { kind: 'service'; id: string; kc: KubeConfig; target: ProxyTarget; matchers?: string; url?: undefined; agent?: undefined; token?: undefined; countedAs?: undefined }
  | { kind: 'external'; id: string; url: string; agent: https.Agent; token?: string; matchers?: string; /** Its answers count with those of the cluster. */ countedAs?: string; kc?: undefined; target?: undefined }

export type Answer<T> = { ok: true; result: T; error?: undefined } | { ok: false; error: MetricsError; result?: undefined }

const TIMEOUT_MS = 15_000
const MAX_BYTES = 5 * 1024 * 1024
const ANSWER_TTL_MS = 30_000
const SOURCE_TTL_MS = 5 * 60_000
/** A failure that may pass (unreachable, timeout...) is retried sooner than a settled answer. */
const FAILURE_TTL_MS = 30_000
const SETTLED_FAILURES = new Set<MetricsError>(['no_prometheus', 'no_cadvisor', 'config'])
/** Ceiling of cached answers, whatever the traffic: past it the oldest go. */
const MAX_ANSWERS = 2000
/** What the cached answers may hold in memory, one of them and all together: a heavier one is given but not kept. */
const MAX_ANSWER_HELD = 16 * 1024 * 1024
const MAX_ANSWERS_HELD = 64 * 1024 * 1024

type Store = {
  sources: Map<string, { at: number; value: { ok: true; source: Source } | { ok: false; error: MetricsError } }>
  answers: Map<string, { at: number; value: Answer<unknown>; held: number }>
}
// On globalThis: Next dev may load this module twice, and both must share the caches.
const g = globalThis as typeof globalThis & { __pxcK8sMetrics?: Store }
const store: Store = (g.__pxcK8sMetrics ??= { sources: new Map(), answers: new Map() })

/** Forget the source chosen for a cluster (its setting changed), and the answers it gave. */
export function clearSourceCache(clusterId: string): void {
  for (const k of store.sources.keys()) if (k.startsWith(`${clusterId}:`)) store.sources.delete(k)
  for (const k of store.answers.keys()) if (k.startsWith(`${clusterId}:`)) store.answers.delete(k)
}

/** Drop what expired; past the ceiling, the oldest (a Map keeps insertion order). */
function prune<V extends { at: number }>(map: Map<string, V>, ttl: number, max: number): void {
  const now = Date.now()
  for (const [k, v] of map) if (now - v.at >= ttl) map.delete(k)
  for (const k of map.keys()) {
    if (map.size <= max) break
    map.delete(k)
  }
}

/** Keeps an answer, unless it is heavy; the oldest go when all together hold too much. */
function keep(key: string, value: Answer<unknown>): void {
  store.answers.delete(key)
  prune(store.answers, ANSWER_TTL_MS, MAX_ANSWERS)
  const held = heldBytes(value.result, MAX_ANSWER_HELD)
  if (held > MAX_ANSWER_HELD) return
  let all = held
  for (const a of store.answers.values()) all += a.held
  for (const [k, a] of store.answers) {
    if (all <= MAX_ANSWERS_HELD) break
    all -= a.held
    store.answers.delete(k)
  }
  store.answers.set(key, { at: Date.now(), value, held })
}

const REGISTRY_ERRORS: Partial<Record<string, MetricsError>> = { timeout: 'timeout', tls: 'tls', blocked: 'blocked', too_large: 'too_large', auth_failed: 'forbidden' }

/**
 * Each failure in its own words. Through the service proxy, a status that is
 * not 2xx comes as a ProxyError: 401/403 a refusal, 400/422 a query Prometheus
 * refused, 502 a body that is not JSON; its timeout says "exceeded".
 */
function errorOf(e: unknown): MetricsError {
  if (e instanceof RegistryError) return REGISTRY_ERRORS[e.code] ?? 'unreachable'
  const msg = e instanceof Error ? e.message : ''
  if (e instanceof ProxyError) {
    if (e.code === 401 || e.code === 403) return 'forbidden'
    if (e.code === 400 || e.code === 422 || e.code === 502) return 'bad_answer'
    if (/too large/i.test(msg)) return 'too_large'
  }
  if (/exceeded|timed? ?out/i.test(msg)) return 'timeout'
  return 'unreachable'
}

/** A Prometheus HTTP API answer, or nothing: anything else is never passed on. */
function parsed(body: unknown): Answer<unknown> {
  const b = body as { status?: unknown; data?: { result?: unknown } } | null
  if (b?.status === 'success' && Array.isArray(b.data?.result)) return { ok: true, result: b.data.result }
  return { ok: false, error: 'bad_answer' }
}

async function ask(source: Source, path: string, query: Record<string, string>): Promise<Answer<unknown>> {
  const key = `${source.id}:${path}:${JSON.stringify(query)}`
  const hit = store.answers.get(key)
  if (hit && Date.now() - hit.at < ANSWER_TTL_MS) return hit.value
  let value: Answer<unknown>
  try {
    if (source.kind === 'service') {
      value = parsed(await proxyGetJson(source.kc, source.target, path, query, { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES }))
    } else {
      const url = `${withoutTrailingSlashes(source.url)}/${path}?${new URLSearchParams(query).toString()}`
      const headers: Record<string, string> = { ...(source.token ? { Authorization: `Bearer ${source.token}` } : {}), Accept: 'application/json' }
      const res = await registryRequest(source.agent, url, { headers, timeoutMs: TIMEOUT_MS, countedAs: source.countedAs })
      if (res.status === 401 || res.status === 403) value = { ok: false, error: 'forbidden' }
      else {
        let body: unknown = null
        try { body = JSON.parse(res.text) } catch { body = null }
        value = parsed(body)
      }
    }
  } catch (e) {
    value = { ok: false, error: errorOf(e) }
  }
  if (value.ok) keep(key, value)
  return value
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end--
  return url.slice(0, end)
}

/** An instant query. */
export function promQuery(source: Source, query: string): Promise<Answer<unknown>> {
  return ask(source, 'api/v1/query', { query })
}

/** A range query over [start, end] every step seconds. */
export function promRange(source: Source, query: string, range: Range): Promise<Answer<unknown>> {
  return ask(source, 'api/v1/query_range', { query, start: String(range.start), end: String(range.end), step: String(range.step) })
}

/** The number a `count(...)` query answered, 0 when it answered nothing. */
export function scalarOf(result: unknown): number {
  const v = Array.isArray(result) ? (result[0] as { value?: [number, string] } | undefined)?.value?.[1] : undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

async function cadvisorSeries(source: Source): Promise<Answer<number>> {
  const r = await promQuery(source, hasCadvisor(source.matchers))
  return r.ok ? { ok: true, result: scalarOf(r.result) } : { ok: false, error: r.error }
}

/** The cluster's Prometheus Services: one outside istio-system first, Istio's addon last. */
async function candidates(core: CoreV1Api, clusterId: string): Promise<ProxyTarget[]> {
  const lists: any[] = await Promise.all(PROMETHEUS_SELECTORS.map(labelSelector => withDeadline(core.listServiceForAllNamespaces({ labelSelector, limit: 20 }))))
  const found: ProxyTarget[] = []
  for (const list of lists) {
    // Never the Service of a namespace a project holds (see outsideProjects).
    for (const t of (await outsideProjects(clusterId, Array.isArray(list?.items) ? list.items : [])).map(prometheusTarget)) {
      if (t && !found.some(f => f.namespace === t.namespace && f.service === t.service)) found.push(t)
    }
  }
  return [...found.filter(t => t.namespace !== 'istio-system'), ...found.filter(t => t.namespace === 'istio-system')]
}

/** Where the cluster's metrics are read, kept five minutes. */
export async function resolveSource(input: BuildKubeClientInput, row: MetricsSourceRow | null): Promise<{ ok: true; source: Source; error?: undefined } | { ok: false; error: MetricsError; source?: undefined }> {
  const key = `${input.clusterId}:${input.credentialVersion}:${JSON.stringify(row ?? {})}`
  const hit = store.sources.get(key)
  const settled = (v: { ok: boolean; error?: MetricsError }) => v.ok || (v.error !== undefined && SETTLED_FAILURES.has(v.error))
  const ttl = (v: { ok: boolean; error?: MetricsError }) => (settled(v) ? SOURCE_TTL_MS : FAILURE_TTL_MS)
  if (hit && Date.now() - hit.at < ttl(hit.value)) return hit.value
  const value = await resolve(input, row)
  prune(store.sources, SOURCE_TTL_MS, MAX_ANSWERS)
  store.sources.set(key, { at: Date.now(), value })
  return value
}

async function resolve(input: BuildKubeClientInput, row: MetricsSourceRow | null): Promise<{ ok: true; source: Source } | { ok: false; error: MetricsError }> {
  const matchers = row?.matchers
  if (row?.mode === 'external' && row.externalUrl) {
    const agent = registryAgent({ caDataPem: row.caDataPem ?? null, insecure: row.insecureSkipTlsVerify })
    return { ok: true, source: { kind: 'external', id: `${input.clusterId}:ext`, url: row.externalUrl, agent, countedAs: clusterName(input.server), ...(row.token ? { token: row.token } : {}), ...(matchers ? { matchers } : {}) } }
  }
  const built = buildKubeClient(input)
  if (!built.ok || !built.kc || !built.makeApiClient) return { ok: false, error: 'config' }
  const kc = built.kc
  const asService = (t: ProxyTarget): Source => ({ kind: 'service', id: `${input.clusterId}:${t.namespace}/${t.service}:${t.port}`, kc, target: t, ...(matchers ? { matchers } : {}) })
  if (row?.mode === 'service' && row.serviceNamespace && row.serviceName && row.servicePort) {
    return { ok: true, source: asService({ namespace: row.serviceNamespace, service: row.serviceName, port: row.servicePort }) }
  }
  return automatic(built.makeApiClient(CoreV1Api), input.clusterId, asService)
}

/** The first Prometheus of the cluster that collects the containers' metrics, asked one after the other. */
async function automatic(core: CoreV1Api, clusterId: string, asService: (t: ProxyTarget) => Source): Promise<{ ok: true; source: Source } | { ok: false; error: MetricsError }> {
  let found: ProxyTarget[]
  try {
    found = await candidates(core, clusterId)
  } catch (e) {
    return { ok: false, error: errorOf(e) }
  }
  if (found.length === 0) return { ok: false, error: 'no_prometheus' }
  let last: MetricsError = 'no_cadvisor'
  for (const t of found) {
    const source = asService(t)
    // One at a time on purpose: the first that answers with series wins, the others are not asked.
    const n = await cadvisorSeries(source)
    if (n.ok && n.result > 0) return { ok: true, source }
    if (!n.ok) last = n.error
  }
  return { ok: false, error: last }
}

/** A configured source tried at once: how many cAdvisor series it holds. */
export async function testSource(input: BuildKubeClientInput, row: MetricsSourceRow): Promise<{ ok: true; series: number; error?: undefined } | { ok: false; error: MetricsError; series?: undefined }> {
  clearSourceCache(input.clusterId)
  const r = await resolveSource(input, row)
  if (!r.ok) return { ok: false, error: r.error }
  const n = await cadvisorSeries(r.source)
  return n.ok ? { ok: true, series: n.result } : { ok: false, error: n.error }
}
