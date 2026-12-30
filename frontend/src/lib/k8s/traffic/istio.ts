// Istio's view of the traffic, from the standard metrics its sidecars export
// to Prometheus: requests (HTTP, gRPC) with their response codes and whether
// they were sent over mutual TLS, their 95th percentile latency, and TCP
// connections. Each pair is counted once: by the destination's sidecar when it
// has one (it sees what was really received, and the TLS mode), else by the
// source's. Pure: the PromQL to send, and the answers turned into pairs.

export const ISTIO_WINDOWS = ['15m', '1h', '24h'] as const
export type IstioWindow = (typeof ISTIO_WINDOWS)[number]

export function isIstioWindow(v: unknown): v is IstioWindow {
  return (ISTIO_WINDOWS as readonly unknown[]).includes(v)
}

const PAIR = 'source_workload, source_workload_namespace, destination_workload, destination_workload_namespace, destination_service'

/** The three instant queries over the window. */
export function istioQueries(window: IstioWindow): { requests: string; latency: string; tcp: string } {
  return {
    requests: `sum by (reporter, ${PAIR}, request_protocol, response_code, grpc_response_status, connection_security_policy) (increase(istio_requests_total[${window}]))`,
    latency: `histogram_quantile(0.95, sum by (le, ${PAIR}) (rate(istio_request_duration_milliseconds_bucket{reporter="destination"}[${window}])))`,
    tcp: `sum by (reporter, ${PAIR}, connection_security_policy) (increase(istio_tcp_connections_opened_total[${window}]))`,
  }
}

export interface MeshEnd {
  namespace: string
  workload: string
}

export interface IstioPair {
  /** Null for a client outside the mesh (no sidecar to say who it is). */
  source: MeshEnd | null
  /** Null for a destination outside the mesh: `service` then names what was called. */
  destination: MeshEnd | null
  service?: string
  /** http, grpc or tcp. */
  protocol: string
  requests: number
  /** Answers 5xx, or a gRPC status other than OK. */
  errors: number
  /** Requests and connections that went over mutual TLS. */
  mtls: number
  connections: number
  p95Ms?: number
}

type Sample = { metric?: Record<string, string>; value?: [number, string] }

function samples(answer: any): Sample[] {
  return answer?.status === 'success' && Array.isArray(answer?.data?.result) ? answer.data.result : []
}

function end(ns?: string, wl?: string): MeshEnd | null {
  return ns && wl && wl !== 'unknown' && ns !== 'unknown' ? { namespace: ns, workload: wl } : null
}

function value(s: Sample): number {
  const v = Number(s.value?.[1])
  return Number.isFinite(v) && v > 0 ? v : 0
}

function keyOf(m: Record<string, string>): string {
  return [m.source_workload_namespace, m.source_workload, m.destination_workload_namespace, m.destination_workload, m.destination_service].map(x => x ?? '').join('|')
}

function isError(m: Record<string, string>): boolean {
  const code = Number(m.response_code)
  const grpc = m.grpc_response_status
  return code >= 500 || (m.request_protocol === 'grpc' && !!grpc && grpc !== '0')
}

/** The rows a pair should be counted from: the destination's sidecar's when it reported, else the source's. */
function byReporter(rows: Sample[]): Map<string, Sample[]> {
  const groups = new Map<string, { destination: Sample[]; source: Sample[] }>()
  for (const s of rows) {
    const m = s.metric ?? {}
    const g = groups.get(keyOf(m)) ?? { destination: [], source: [] }
    if (m.reporter === 'destination') g.destination.push(s)
    else g.source.push(s)
    groups.set(keyOf(m), g)
  }
  return new Map([...groups].map(([k, g]) => [k, g.destination.length ? g.destination : g.source]))
}

function pairOf(m: Record<string, string>, protocol: string): IstioPair {
  const service = m.destination_service && m.destination_service !== 'unknown' ? m.destination_service : undefined
  return {
    source: end(m.source_workload_namespace, m.source_workload),
    destination: end(m.destination_workload_namespace, m.destination_workload),
    ...(service ? { service } : {}),
    protocol,
    requests: 0,
    errors: 0,
    mtls: 0,
    connections: 0,
  }
}

function addRequests(pairs: Map<string, IstioPair>, answer: unknown): void {
  for (const [key, rows] of byReporter(samples(answer))) {
    for (const s of rows) {
      const m = s.metric ?? {}
      const n = value(s)
      const p = pairs.get(key) ?? pairOf(m, m.request_protocol || 'http')
      p.requests += n
      if (isError(m)) p.errors += n
      if (m.connection_security_policy === 'mutual_tls') p.mtls += n
      pairs.set(key, p)
    }
  }
}

function addConnections(pairs: Map<string, IstioPair>, answer: unknown): void {
  for (const [key, rows] of byReporter(samples(answer))) {
    for (const s of rows) {
      const m = s.metric ?? {}
      const n = value(s)
      const p = pairs.get(key) ?? pairOf(m, 'tcp')
      p.connections += n
      if (m.connection_security_policy === 'mutual_tls') p.mtls += n
      pairs.set(key, p)
    }
  }
}

function addLatency(pairs: Map<string, IstioPair>, answer: unknown): void {
  for (const s of samples(answer)) {
    const p = pairs.get(keyOf(s.metric ?? {}))
    const v = Number(s.value?.[1])
    if (p && Number.isFinite(v)) p.p95Ms = Math.round(v * 10) / 10
  }
}

/** The pairs of the three answers (Prometheus `/api/v1/query` bodies); pairs with nothing counted are left out. */
export function istioPairs(answers: { requests: unknown; latency: unknown; tcp: unknown }): IstioPair[] {
  const pairs = new Map<string, IstioPair>()
  addRequests(pairs, answers.requests)
  addConnections(pairs, answers.tcp)
  addLatency(pairs, answers.latency)
  return [...pairs.values()]
    .map(p => ({ ...p, requests: Math.round(p.requests), errors: Math.round(p.errors), mtls: Math.round(p.mtls), connections: Math.round(p.connections) }))
    .filter(p => p.requests > 0 || p.connections > 0)
}
