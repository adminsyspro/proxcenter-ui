// The cluster's traffic from Hubble: the latest flows Hubble Relay holds (the
// ring buffer of every node, a few minutes on a busy cluster), read through a
// port-forward to a relay pod, and turned into a graph with the network
// policies covering each pair (./networkPolicies). One read is a few
// megabytes at most and takes a second or two, so a graph is kept 15 s per
// cluster and namespace: viewers refreshing together cost one read. Proxmox is
// never called.

import { ApisApi, CoreV1Api, CustomObjectsApi, NetworkingV1Api } from '@kubernetes/client-node'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { findHubbleRelay } from './integrations'
import { getIsolatingPolicies } from './networkPolicies'
import { grpcServerStream, portForward, RELAY_PORT, RelayError } from './hubbleRelay'
import { ProtobufError } from '../traffic/protobuf'
import { decodeResponse, getFlowsRequest, GET_FLOWS_PATH, type Flow } from '../traffic/hubble'
import { buildTraffic, type TrafficReport } from '../traffic/model'
import type { K8sErrorCode } from '../types'

/** The latest flows asked of the relay: enough for a few minutes of a small cluster, bounded on a large one. */
export const FLOW_LIMIT = 5000
const MAX_BYTES = 8 * 1024 * 1024
const RELAY_TIMEOUT_MS = 15_000
const CACHE_TTL_MS = 15_000
const CACHE_MAX = 100
const PER_CALL_TIMEOUT_MS = 10_000

export type TrafficErrorCode = K8sErrorCode | 'relay'

const graphs = new Map<string, { report: TrafficReport; expiresAt: number }>()

export function clearTrafficCache(): void {
  graphs.clear()
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    p.then(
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

/** The traffic graph of the cluster, or of one namespace. 404 without Hubble Relay. */
export async function getTraffic(input: BuildKubeClientInput, namespace?: string): Promise<{ ok: boolean; errorCode?: TrafficErrorCode; value?: TrafficReport }> {
  const key = `${input.clusterId}:${input.credentialVersion}:${namespace ?? ''}`
  const hit = graphs.get(key)
  if (hit && hit.expiresAt > Date.now()) return { ok: true, value: hit.report }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const core = built.makeApiClient(CoreV1Api)
    const relay = await findHubbleRelay(input, core)
    if (!relay) return { ok: false, errorCode: 'not_found' }
    const pods: any = await withDeadline(core.listNamespacedPod({ namespace: relay.namespace, labelSelector: relay.selector, limit: 20 }))
    const pod = readyPod(Array.isArray(pods?.items) ? pods.items : [])
    if (!pod) return { ok: false, errorCode: 'relay' }
    const policies = getIsolatingPolicies(input, {
      networking: built.makeApiClient(NetworkingV1Api),
      custom: built.makeApiClient(CustomObjectsApi),
      apis: built.makeApiClient(ApisApi),
    })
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
    const report = buildTraffic(flows, { namespace, lost, policies: await policies })
    if (graphs.size >= CACHE_MAX) {
      const oldest = graphs.keys().next().value
      if (oldest !== undefined) graphs.delete(oldest)
    }
    graphs.set(key, { report, expiresAt: Date.now() + CACHE_TTL_MS })
    return { ok: true, value: report }
  } catch (e) {
    return { ok: false, errorCode: relayFailure(e) }
  }
}
