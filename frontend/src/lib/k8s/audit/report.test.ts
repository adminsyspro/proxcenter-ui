import { describe, it, expect, vi, beforeEach } from 'vitest'

const { renderPdf } = vi.hoisted(() => ({ renderPdf: vi.fn() }))
vi.mock('@/lib/reporting/weasyprintClient', () => ({ renderPdf }))
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { buildK8sFrameworkReportPdf, k8sCheckDetail, k8sCheckName, k8sFrameworkReportHtml } from './report'
import { runK8sAudit } from './checks'

const inventory: any = { workloads: [], namespaces: [{ name: 'web', labels: {} }], networkPolicyNamespaces: [], serviceAccounts: [], roles: [], bindings: [], truncated: [] }
const entry = { checks: runK8sAudit(inventory), truncated: [], collectedAt: 0 }
const branding = { brandColor: '#E57000', logoDataUri: '', appName: 'ProxCenter' } as any
const now = new Date('2026-11-29T10:00:00Z')

beforeEach(() => renderPdf.mockReset())

describe('Kubernetes framework report', () => {
  it('names the checks in English, the cluster on the cover, the framework in the file name', () => {
    expect(k8sCheckName('k8s_network_policies')).toBe('Namespaces without NetworkPolicy')
    expect(k8sCheckName('unknown')).toBe('unknown')
    const built = k8sFrameworkReportHtml({ frameworkId: 'cis-kubernetes', clusterName: 'lab-k3s', entry, acceptances: [], branding, now })!
    expect(built.filename).toBe('cis-kubernetes-lab-k3s-2026-11-29.pdf')
    expect(built.html).toContain('CIS Kubernetes Benchmark')
    expect(built.html).toContain('Kubernetes cluster')
    expect(built.html).toContain('lab-k3s')
    expect(built.html).toContain('Namespaces without NetworkPolicy')
    expect(built.html).toContain('1 of 1 resources fail')
    expect(k8sFrameworkReportHtml({ frameworkId: 'nope', clusterName: 'x', entry, acceptances: [], branding })).toBeNull()
  })

  it('renders the PDF, and says why when it cannot', async () => {
    renderPdf.mockResolvedValueOnce({ ok: true, pdf: Buffer.from('%PDF') })
    expect(await buildK8sFrameworkReportPdf({ frameworkId: 'nist-800-53-r5', clusterName: 'lab-k3s', entry, acceptances: [], branding, now }))
      .toEqual({ ok: true, pdf: Buffer.from('%PDF'), filename: 'nist-800-53-r5-lab-k3s-2026-11-29.pdf' })
    renderPdf.mockResolvedValueOnce({ ok: false, error: 'sidecar down' })
    expect(await buildK8sFrameworkReportPdf({ frameworkId: 'cmmc-l2', clusterName: 'c', entry, acceptances: [], branding })).toEqual({ ok: false, error: 'sidecar down' })
    renderPdf.mockResolvedValueOnce({ ok: false })
    expect(await buildK8sFrameworkReportPdf({ frameworkId: 'cmmc-l2', clusterName: 'c', entry, acceptances: [], branding })).toEqual({ ok: false, error: 'PDF generation failed' })
    expect(await buildK8sFrameworkReportPdf({ frameworkId: 'nope', clusterName: 'c', entry, acceptances: [], branding })).toEqual({ ok: false, error: 'unknown framework' })
  })
  it('says how many resources fail, how many RBAC objects are found, nothing for a passing check', () => {
    const base: any = { status: 'fail', category: 'workloads', affected: 3, total: 41 }
    expect(k8sCheckDetail(base)).toBe('3 of 41 resources fail')
    expect(k8sCheckDetail({ ...base, incomplete: true })).toBe('3 of 41 resources fail (lists cut at their cap)')
    expect(k8sCheckDetail({ ...base, category: 'rbac' })).toBe('3 found')
    expect(k8sCheckDetail({ ...base, status: 'pass', affected: 0 })).toBeUndefined()
    expect(k8sCheckDetail({ ...base, status: 'skip', details: 'no workload' })).toBe('no workload')
    expect(k8sCheckDetail({ ...base, status: 'skip', reason: 'no_apiserver_pod' })).toMatch(/API server does not run in a pod/)
  })
})
