// The cluster's traffic from Hubble and from Istio, whichever runs (both
// merge on the same graph). Hubble: the latest flows Hubble Relay holds (the
// ring buffer of every node, a few minutes on a busy cluster), read through a
// port-forward to a relay pod. Istio: three instant queries on Prometheus over
// a window, through the API server's service proxy. The network policies
// covering each pair come from ./networkPolicies. One read is a few megabytes
// at most and takes a second or two, so a graph is kept 15 s per cluster,
// namespace and window: viewers refreshing together cost one read. When one
// source fails the graph shows the other and says so. Proxmox is never called.

import { ApisApi, AppsV1Api, CoreV1Api, CustomObjectsApi, NetworkingV1Api, type KubeConfig } from '@kubernetes/client-node'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { INTEGRATION_GROUPS, findHubbleRelay, findPrometheus, type RelayService } from './integrations'
import { getIsolatingPolicies, getWorkloadLabels } from './networkPolicies'
import { groupVersions } from './discovery'
import { ProxyError, proxyGetJson, type ProxyTarget } from './serviceProxy'
import { istioPairs, istioQueries, type IstioPair, type IstioWindow } from '../traffic/istio'
import { grpcServerStream, portForward, RELAY_PORT, RelayError } from './hubbleRelay'
import { ProtobufError } from '../traffic/protobuf'
import { decodeResponse, getFlowsRequest, GET_FLOWS_PATH, type Flow } from '../traffic/hubble'
import { buildTraffic, type TrafficReport, type TrafficSource } from '../traffic/model'
import type { K8sErrorCode } from '../types'

/** The latest flows asked of the relay: enough for a few minutes of a small cluster, bounded on a large one. */
export const FLOW_LIMIT = 5000
const MAX_BYTES = 8 * 1024 * 1024
const RELAY_TIMEOUT_MS = 15_000
const CACHE_TTL_MS = 15_000
const CACHE_MAX = 100
const PER_CALL_TIMEOUT_MS = 10_000
const PROMETHEUS_TIMEOUT_MS = 20_000
const PROMETHEUS_MAX_BYTES = 4 * 1024 * 1024

export type TrafficErrorCode = K8sErrorCode | 'relay' | 'prometheus'

const graphs = new Map<string, { report: TrafficReport; expiresAt: number }>()

export function clearTrafficCache(): void {
  graphs.clear()
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** A running, ready relay pod among those the Service selects. */
export function readyPod(pods: any[]): string | null {
  const ready = pods.find(p => p?.status?.phase === 'Running'
    && !p?.metadata?.deletionTimestamp
    && (p?.status?.conditions ?? []).some((c: any) => c?.type === 'Ready' && c?.status === 'True'))
  return typeof ready?.metadata?.name === 'string' ? ready.metadata.name : null
}

function relayFailure(e: unknown): TrafficErrorCode {
  if (e instanceof RelayError) return e.code === 'forbidden' ? 'forbidden' : 'relay'
  if (e instanceof ProtobufError) return 'relay'
  return classifyK8sError(e)
}

function prometheusFailure(e: unknown): TrafficErrorCode {
  if (e instanceof ProxyError) return e.code === 403 ? 'forbidden' : 'prometheus'
  return classifyK8sError(e)
}

/** Hubble's latest flows, through a ready relay pod. Throws when the relay cannot be read. */
async function readHubble(input: BuildKubeClientInput, core: CoreV1Api, relay: RelayService, namespace?: string): Promise<{ flows: Flow[]; lost: number }> {
  const pods: any = await withDeadline(core.listNamespacedPod({ namespace: relay.namespace, labelSelector: relay.selector, limit: 20 }))
  const pod = readyPod(Array.isArray(pods?.items) ? pods.items : [])
  if (!pod) throw new RelayError('no ready Hubble Relay pod', 'relay')
  const connection = await portForward(input, relay.namespace, pod, RELAY_PORT)
  const messages = await grpcServerStream(connection, GET_FLOWS_PATH, getFlowsRequest(FLOW_LIMIT, namespace), {
    timeoutMs: RELAY_TIMEOUT_MS,
    maxBytes: MAX_BYTES,
    maxMessages: FLOW_LIMIT + 100,
  })
  const flows: Flow[] = []
  let lost = 0
  for (const m of messages) {
    const r = decodeResponse(m)
    if (r.flow) flows.push(r.flow)
    lost += r.lost
  }
  return { flows, lost }
}

/** Istio's pairs over the window, from Prometheus. Throws when Prometheus cannot be read. */
async function readIstio(kc: KubeConfig, target: ProxyTarget, window: IstioWindow): Promise<IstioPair[]> {
  const q = istioQueries(window)
  const ask = (query: string) => proxyGetJson(kc, target, 'api/v1/query', { query }, { timeoutMs: PROMETHEUS_TIMEOUT_MS, maxBytes: PROMETHEUS_MAX_BYTES })
  const [requests, latency, tcp] = await Promise.all([ask(q.requests), ask(q.latency), ask(q.tcp)])
  return istioPairs({ requests, latency, tcp })
}

type Read<T> = { ok: true; value: T; error?: undefined } | { ok: false; error: TrafficErrorCode; value?: undefined } | null

const settle = <T>(p: Promise<T>, failure: (e: unknown) => TrafficErrorCode): Promise<Read<T>> =>
  p.then(value => ({ ok: true as const, value }), e => ({ ok: false as const, error: failure(e) }))

type Built = ReturnType<typeof buildKubeClient>
type Hubble = Read<{ flows: Flow[]; lost: number }>
type Istio = Read<IstioPair[]>

/** The sources the cluster runs: Hubble Relay, and Prometheus when Istio's API is served. */
async function findSources(input: BuildKubeClientInput, built: Built, core: CoreV1Api) {
  const versions = await groupVersions(input, built.makeApiClient!(ApisApi))
  const [relay, prometheus] = await Promise.all([
    findHubbleRelay(input, core),
    versions.has(INTEGRATION_GROUPS.istio) ? findPrometheus(input, core) : Promise.resolve(null),
  ])
  return { relay, prometheus }
}

/** Which sources answered and which failed; the error to give when none answered. */
function outcome(hubble: Hubble, istio: Istio): { sources: TrafficSource[]; failed: TrafficSource[]; error?: TrafficErrorCode } {
  const sources: TrafficSource[] = []
  const failed: TrafficSource[] = []
  for (const [name, read] of [['hubble', hubble], ['istio', istio]] as const) {
    if (read?.ok) sources.push(name)
    else if (read) failed.push(name)
  }
  if (sources.length) return { sources, failed }
  const first = hubble ?? istio
  return { sources, failed, error: first && !first.ok ? first.error : 'unreachable' }
}

function remember(key: string, report: TrafficReport): void {
  if (graphs.size >= CACHE_MAX) {
    const oldest = graphs.keys().next().value
    if (oldest !== undefined) graphs.delete(oldest)
  }
  graphs.set(key, { report, expiresAt: Date.now() + CACHE_TTL_MS })
}

/**
 * The traffic graph of the cluster, or of one namespace: Hubble's flows and Istio's pairs over `window`,
 * whichever the cluster runs. 404 with neither; the error of the only source when it fails.
 */
export async function getTraffic(input: BuildKubeClientInput, namespace?: string, window: IstioWindow = '15m'): Promise<{ ok: boolean; errorCode?: TrafficErrorCode; value?: TrafficReport }> {
  const key = `${input.clusterId}:${input.credentialVersion}:${namespace ?? ''}:${window}`
  const hit = graphs.get(key)
  if (hit && hit.expiresAt > Date.now()) return { ok: true, value: hit.report }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient || !built.kc) return { ok: false, errorCode: 'config' }
  const kc = built.kc
  try {
    const core = built.makeApiClient(CoreV1Api)
    const { relay, prometheus } = await findSources(input, built, core)
    if (!relay && !prometheus) return { ok: false, errorCode: 'not_found' }
    const policies = getIsolatingPolicies(input, {
      networking: built.makeApiClient(NetworkingV1Api),
      custom: built.makeApiClient(CustomObjectsApi),
      apis: built.makeApiClient(ApisApi),
    })
    const [hubble, istio]: [Hubble, Istio] = await Promise.all([
      relay ? settle(readHubble(input, core, relay, namespace), relayFailure) : Promise.resolve(null),
      prometheus ? settle(readIstio(kc, prometheus, window), prometheusFailure) : Promise.resolve(null),
    ])
    const { sources, failed, error } = outcome(hubble, istio)
    if (error) return { ok: false, errorCode: error }
    const known = await policies
    const meshPairs = istio?.ok ? istio.value : undefined
    // The labels of workloads only Istio saw, for their isolation (Hubble gives the labels of the rest).
    const workloadLabels = meshPairs?.length && known ? await getWorkloadLabels(input, built.makeApiClient(AppsV1Api)) : null
    const read = hubble?.ok ? hubble.value : { flows: [], lost: 0 }
    const report = buildTraffic(read.flows, {
      namespace, lost: read.lost, policies: known, istio: meshPairs, workloadLabels: workloadLabels ?? undefined,
      sources, failed, window: prometheus ? window : undefined,
    })
    remember(key, report)
    return { ok: true, value: report }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
