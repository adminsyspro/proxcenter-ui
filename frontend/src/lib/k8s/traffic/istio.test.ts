import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { istioPairs, istioQueries, isIstioWindow } from './istio'

/** Prometheus answers on the lab (Istio 1.32, sidecars on pxc-shop and pxc-intruder), over 15 minutes. */
const LAB = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'istio-prometheus-hub-cilium.json'), 'utf8'))

const answer = (rows: { metric: Record<string, string>; value: string }[]) => ({ status: 'success', data: { resultType: 'vector', result: rows.map(r => ({ metric: r.metric, value: [0, r.value] })) } })

describe('Istio metrics', () => {
  it('asks Prometheus over the window', () => {
    const q = istioQueries('1h')
    expect(q.requests).toContain('increase(istio_requests_total[1h])')
    expect(q.latency).toContain('histogram_quantile(0.95')
    expect(q.latency).toContain('reporter="destination"')
    expect(q.tcp).toContain('istio_tcp_connections_opened_total[1h]')
    expect(isIstioWindow('24h')).toBe(true)
    expect(isIstioWindow('7d')).toBe(false)
  })

  it('turns the lab answers into pairs, counted by the destination sidecar when it reported', () => {
    const pairs = istioPairs(LAB)
    const find = (src: string, dst: string | null) => pairs.find(p => p.source?.workload === src && (p.destination?.workload ?? null) === dst)
    expect(find('storefront', 'catalog')).toEqual({
      source: { namespace: 'pxc-shop', workload: 'storefront' }, destination: { namespace: 'pxc-shop', workload: 'catalog' },
      service: 'catalog.pxc-shop.svc.cluster.local', protocol: 'http', requests: 577, errors: 0, mtls: 577, connections: 0, p95Ms: 0.7,
    })
    expect(find('storefront', 'cart')).toMatchObject({ protocol: 'tcp', connections: 23, mtls: 23 })
    // Refused by the policy: only the source's sidecar counted these, in clear.
    expect(find('scanner', 'cart')).toMatchObject({ protocol: 'tcp', connections: 71, mtls: 0 })
    expect(find('storefront', null)).toMatchObject({ protocol: 'tcp', connections: 1151 })
    // A pair with nothing counted (the old client outside the mesh, now gone) is left out.
    expect(pairs.some(p => p.source === null)).toBe(false)
  })

  it('counts 5xx answers and failed gRPC calls as errors, and clients without a sidecar', () => {
    const pairs = istioPairs({
      requests: answer([
        { metric: { reporter: 'destination', source_workload: 'unknown', source_workload_namespace: 'unknown', destination_workload: 'api', destination_workload_namespace: 'b', request_protocol: 'http', response_code: '503', connection_security_policy: 'none' }, value: '4' },
        { metric: { reporter: 'destination', source_workload: 'unknown', source_workload_namespace: 'unknown', destination_workload: 'api', destination_workload_namespace: 'b', request_protocol: 'http', response_code: '200', connection_security_policy: 'none' }, value: '6' },
        { metric: { reporter: 'destination', source_workload: 'web', source_workload_namespace: 'a', destination_workload: 'grpc', destination_workload_namespace: 'b', request_protocol: 'grpc', response_code: '200', grpc_response_status: '14', connection_security_policy: 'mutual_tls' }, value: '2' },
        { metric: { reporter: 'destination', source_workload: 'web', source_workload_namespace: 'a', destination_workload: 'grpc', destination_workload_namespace: 'b', request_protocol: 'grpc', response_code: '200', grpc_response_status: '0', connection_security_policy: 'mutual_tls' }, value: 'NaN' },
      ]),
      latency: { status: 'error' },
      tcp: null,
    })
    expect(pairs).toEqual([
      { source: null, destination: { namespace: 'b', workload: 'api' }, protocol: 'http', requests: 10, errors: 4, mtls: 0, connections: 0 },
      { source: { namespace: 'a', workload: 'web' }, destination: { namespace: 'b', workload: 'grpc' }, protocol: 'grpc', requests: 2, errors: 2, mtls: 2, connections: 0 },
    ])
    expect(istioPairs({ requests: undefined, latency: undefined, tcp: undefined })).toEqual([])
  })
})
