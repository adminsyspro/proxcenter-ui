import { describe, it, expect } from 'vitest'
import lab from './__fixtures__/lab-k3s.json'
import {
  countsOf, detailFromReport, imageOf, replicaSetOwners, rowFromMetadata, rowFromReport, sortRows, totals, withDeployments,
  type VulnRow,
} from './model'

// Reports written by Trivy Operator 0.76.1 on the lab cluster, findings trimmed to three per severity.
const proxy: any = structuredClone(lab.items[0])
const busybox: any = structuredClone(lab.items[1])

describe('rows', () => {
  it('reads a report identity from its labels and its counts from the summary', () => {
    expect(rowFromReport(proxy)).toMatchObject({
      namespace: 'pxc-shop', name: 'replicaset-proxy-7988fb7cb-proxy', workloadKind: 'ReplicaSet', workloadName: 'proxy-7988fb7cb',
      container: 'proxy', image: 'library/nginx:1.27-alpine', critical: 3, high: 37, medium: 20, low: 6, scannedAt: expect.any(String),
    })
    expect(rowFromReport(busybox)).toMatchObject({ critical: 0, high: 0, image: 'library/busybox:latest' })
    expect(rowFromReport({ metadata: {} })).toBeNull()
    expect(rowFromMetadata({ namespace: 'a', name: 'b' })).toEqual({ namespace: 'a', name: 'b', workloadKind: '', workloadName: '', container: '' })
  })
  it('names images like docker pull, other registries in full', () => {
    expect(imageOf({ registry: { server: 'ghcr.io' }, artifact: { repository: 'stefanprodan/podinfo', tag: '6.17.0' } })).toBe('ghcr.io/stefanprodan/podinfo:6.17.0')
    expect(imageOf({ artifact: { repository: 'x' } })).toBe('x')
    expect(imageOf({})).toBeUndefined()
    expect(countsOf({ summary: { criticalCount: -1, highCount: 'x' } })).toEqual({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 })
  })
  it('sorts worst first, unread reports last, and adds the counts', () => {
    const rows: VulnRow[] = [
      { namespace: 'a', name: 'pending', workloadKind: 'Pod', workloadName: 'p', container: 'c', pending: true },
      rowFromReport(busybox)!,
      rowFromReport(proxy)!,
      { ...rowFromReport(proxy)!, name: 'tie', high: 40 },
    ]
    expect(sortRows(rows).map(r => r.name)).toEqual(['tie', 'replicaset-proxy-7988fb7cb-proxy', 'replicaset-broken-766cdfdfbb-busybox', 'pending'])
    expect(totals(rows)).toEqual({ critical: 6, high: 77, medium: 40, low: 12, unknown: 338 })
  })
  it('names the Deployment owning a ReplicaSet, the ReplicaSet kept', () => {
    const owners = replicaSetOwners([
      { metadata: { namespace: 'pxc-shop', name: 'proxy-7988fb7cb', ownerReferences: [{ kind: 'Deployment', name: 'proxy', controller: true }] } },
      { namespace: 'x', name: 'lonely', ownerReferences: [] },
    ])
    expect(owners).toEqual(new Map([['pxc-shop/proxy-7988fb7cb', 'proxy']]))
    const [named, other] = withDeployments([rowFromReport(proxy)!, { ...rowFromReport(proxy)!, workloadName: 'unknown-rs' }], owners)
    expect(named).toMatchObject({ workloadKind: 'Deployment', workloadName: 'proxy', replicaSet: 'proxy-7988fb7cb' })
    expect(other.workloadKind).toBe('ReplicaSet')
    const job = { ...rowFromReport(proxy)!, workloadKind: 'Job' }
    expect(withDeployments([job], owners)[0]).toBe(job)
  })
})

describe('detailFromReport', () => {
  it('lists findings most severe first, then by score, with fixes and links', () => {
    const d = detailFromReport(proxy)!
    expect(d.vulnerabilities).toHaveLength(15)
    expect(d.vulnerabilities.map(v => v.severity).slice(0, 4)).toEqual(['CRITICAL', 'CRITICAL', 'CRITICAL', 'HIGH'])
    expect(d.vulnerabilities[0]).toMatchObject({ id: 'CVE-2026-111497', package: 'brotli-libs', fixed: '1.1.1-r0', score: 9.8, link: expect.stringMatching(/^https:\/\//) })
    expect(d).toMatchObject({ os: 'alpine 3.21.3', scanner: 'Trivy 0.76.1', digest: expect.stringMatching(/^sha256:/) })
    expect(detailFromReport(busybox)!.vulnerabilities).toEqual([])
    expect(detailFromReport({})).toBeNull()
  })
  it('keeps only web links, reads a CVSS v3 score, and takes an unknown severity as UNKNOWN', () => {
    const d = detailFromReport({
      ...proxy,
      report: {
        ...proxy.report,
        vulnerabilities: [
          { vulnerabilityID: 'CVE-1', severity: 'WEIRD', resource: 'p', installedVersion: '1', primaryLink: 'javascript:alert(1)', cvss: { nvd: { V3Score: 6.1 } } },
          { vulnerabilityID: 'CVE-2', severity: 'LOW', resource: 'p', installedVersion: '1' },
          { severity: 'HIGH' },
        ],
      },
    })!
    expect(d.vulnerabilities).toEqual([
      { id: 'CVE-2', severity: 'LOW', package: 'p', installed: '1' },
      { id: 'CVE-1', severity: 'UNKNOWN', package: 'p', installed: '1', score: 6.1 },
    ])
  })
})
