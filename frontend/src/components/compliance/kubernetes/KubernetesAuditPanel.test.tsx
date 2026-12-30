import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import KubernetesAuditPanel from './KubernetesAuditPanel'
import { isPerResource, scoreColor, sortChecks, type AuditCheck } from './k8sAuditUi'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const check = (over: Partial<AuditCheck>): AuditCheck => ({ id: 'k8s_privileged_containers', category: 'workloads', severity: 'critical', status: 'pass', earned: 15, maxPoints: 15, total: 4, affected: 0, findings: [], ...over })
const view = {
  cluster: { id: 'c1', name: 'lab-k3s' },
  checks: [
    check({}),
    check({ id: 'k8s_resource_limits', severity: 'medium', status: 'fail', earned: 2, maxPoints: 5, affected: 3, total: 4, findings: Array.from({ length: 12 }, (_, i) => ({ kind: 'Deployment', namespace: 'shop', name: `w${i}`, container: 'app', detail: 'cpu, memory' })) }),
    check({ id: 'k8s_rbac_wildcards', category: 'rbac', severity: 'high', status: 'accepted', rawStatus: 'fail', earned: 0, maxPoints: 10, affected: 2, total: 1, findings: [{ kind: 'ClusterRole', name: 'ci-bot', detail: '* on pods' }], acceptance: { justification: 'k3s roles', acceptedBy: 'a@b', acceptedAt: '2026-11-29T10:00:00Z', expiresAt: null } }),
  ],
  refs: {
    k8s_resource_limits: { nsa: 'resourcePolicies', controls: [{ frameworkId: 'nist-800-53-r5', framework: 'NIST SP 800-53', ids: ['CM-6'] }] },
    k8s_privileged_containers: { cis: '5.2.2', nsa: 'podSecurity', controls: [] },
    k8s_rbac_wildcards: { cis: '5.1.3', nsa: 'authorization', controls: [] },
  },
  summary: { score: 61, passed: 1, failed: 1, warnings: 0, accepted: 1, skipped: 0, critical: 0, total: 3 },
  frameworks: [{ id: 'nist-800-53-r5', name: 'NIST SP 800-53', satisfied: 2, partial: 1, failed: 1, assessed: 4 }],
  truncated: ['pods'],
  collectedAt: '2026-11-29T10:00:00Z',
}

function stub(over: Record<string, { status?: number; body: unknown }> = {}) {
  const routes: Record<string, { status?: number; body: unknown }> = {
    'GET /api/v1/compliance/kubernetes/c1': { body: view },
    ...over,
  }
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`
    const a = routes[key] ?? { status: 404, body: { error: 'not_found' } }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('k8sAuditUi', () => {
  it('sorts failures first, then gravity; colours the score; RBAC counts', () => {
    expect(sortChecks([check({ status: 'pass' }), check({ id: 'a', status: 'warning', severity: 'low' }), check({ id: 'b', status: 'fail', severity: 'medium' }), check({ id: 'c', status: 'fail', severity: 'critical' })]).map(c => c.id)).toEqual(['c', 'b', 'a', 'k8s_privileged_containers'])
    expect([scoreColor(85), scoreColor(60), scoreColor(10)]).toEqual(['success', 'warning', 'error'])
    expect(isPerResource(check({ category: 'rbac' }))).toBe(false)
  })
})

describe('KubernetesAuditPanel', () => {
  it('reads the cluster, shows the score, frameworks, checks and a check in detail; a scan rereads it', async () => {
    const fetchMock = stub()
    const { rerender } = renderWithProviders(<KubernetesAuditPanel clusterId="c1" />)
    expect(await screen.findByText('61%')).toBeTruthy()
    expect(screen.getByText('NIST SP 800-53')).toBeTruthy()
    expect(screen.getByText(/Lists cut at 500 entries \(pods\)/)).toBeTruthy()
    expect(screen.getByText('3 / 4')).toBeTruthy()
    const rows = screen.getAllByRole('row').map(r => r.textContent ?? '')
    expect(rows.findIndex(r => r.includes('Missing CPU or memory limits'))).toBeLessThan(rows.findIndex(r => r.includes('Privileged containers')))
    fireEvent.click(screen.getByText('Missing CPU or memory limits'))
    expect(await screen.findByText('NSA-CISA: Resource policies')).toBeTruthy()
    expect(screen.getByText('NIST SP 800-53 : CM-6')).toBeTruthy()
    expect(screen.getByText(/limits: \{ cpu: 500m/)).toBeTruthy()
    expect(screen.getByText('3 resources fail')).toBeTruthy()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/compliance/kubernetes/c1')
    rerender(<KubernetesAuditPanel clusterId="c1" scanTick={1} />)
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/c1?refresh=1'))).toBe(true))
  })

  it('shows an accepted risk with its revoke button, filters by category, tells the busy state', async () => {
    stub()
    const onBusy = vi.fn()
    renderWithProviders(<KubernetesAuditPanel clusterId="c1" onBusyChange={onBusy} />)
    fireEvent.click(await screen.findByText('Wildcards in roles'))
    expect(await screen.findByText(/k3s roles/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke acceptance' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Cancel/ }))
    fireEvent.click(screen.getAllByText('RBAC', { selector: '.MuiChip-label' })[0])
    await waitFor(() => expect(screen.queryByText('Missing CPU or memory limits')).toBeNull())
    expect(onBusy.mock.calls.map(c => c[0])).toEqual([true, false])
  })

  it('says which checks a Kyverno rule in Enforce guards, and only those', async () => {
    stub({ 'GET /api/v1/compliance/kubernetes/c1': { body: { ...view, enforcedBy: { k8s_resource_limits: 'require-resources' } } } })
    renderWithProviders(<KubernetesAuditPanel clusterId="c1" />)
    const chip = await screen.findByTestId('enforced-k8s_resource_limits')
    expect(chip.textContent).toBe('Enforced by Kyverno')
    expect(screen.queryByTestId('enforced-k8s_privileged_containers')).toBeNull()
  })

  it('says when the audit cannot be read', async () => {
    stub({ 'GET /api/v1/compliance/kubernetes/c1': { status: 403, body: { error: 'forbidden' } } })
    renderWithProviders(<KubernetesAuditPanel clusterId="c1" />)
    expect(await screen.findByText(/may not read everything the audit needs/)).toBeTruthy()
  })
})

describe('a check that could not be judged', () => {
  it('says why, and names the source of a failed NodeRestriction', async () => {
    stub({ 'GET /api/v1/compliance/kubernetes/c1': { body: { ...view, checks: [
      check({ id: 'k8s_node_restriction', category: 'cluster', severity: 'high', status: 'skip', earned: 10, maxPoints: 10, total: 0, reason: 'no_apiserver_pod' }),
    ] } } })
    renderWithProviders(<KubernetesAuditPanel clusterId="c1" />)
    fireEvent.click(await screen.findByText('NodeRestriction admission plugin'))
    expect(await screen.findByText(/API server does not run in a pod/)).toBeTruthy()
  })
})
