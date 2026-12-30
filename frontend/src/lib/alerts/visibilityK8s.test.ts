/**
 * Kubernetes alerts (connection_id "k8s:<clusterId>", raised by the
 * orchestrator's fleet sweep): seen by the tenant that owns the cluster and
 * by the provider, always with k8s.view; the connection gates do not apply.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { permMock, listMock, ruleVisibleMock } = vi.hoisted(() => ({ permMock: vi.fn(), listMock: vi.fn(), ruleVisibleMock: vi.fn() }))

vi.mock('@/lib/cache/vmMetaCache', () => ({ resolveVmMeta: vi.fn().mockReturnValue(null), findVmMetaByVmid: vi.fn() }))
vi.mock('@/lib/alerts/ruleOwners', () => ({ ruleVisibleToTenant: (...a: unknown[]) => ruleVisibleMock(...a) }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default' }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: unknown[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: unknown[]) => permMock(...a), requireK8sSharedPermission: (...a: unknown[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/k8s/repository', () => ({ listClusters: (...a: unknown[]) => listMock(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))

import { isAlertVisibleToTenant, type AlertVisibilityCtx } from './visibility'

const alert = (cluster: string) => ({ connection_id: `k8s:${cluster}`, resource_type: 'deployment', resource: 'lab/deployment/shop/web' })

const ctx = (over: Partial<AlertVisibilityCtx> = {}): AlertVisibilityCtx => ({
  tenantId: 't1', tenantConnectionIds: new Set<string>(), vdcScope: null, infraKind: 'msp', ...over,
})

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  listMock.mockReset().mockImplementation(async (tenantId: string) => (tenantId === 't1' ? [{ id: 'mine' }] : [{ id: 'provider-cluster' }]))
  ruleVisibleMock.mockReset()
})

describe('Kubernetes alert visibility', () => {
  it('shows an alert of a cluster the tenant owns, though no connection carries it', async () => {
    expect(await isAlertVisibleToTenant(alert('mine'), ctx())).toBe(true)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
  })

  it('hides an alert of another tenant cluster', async () => {
    expect(await isAlertVisibleToTenant(alert('theirs'), ctx())).toBe(false)
    expect(await isAlertVisibleToTenant(alert('theirs'), ctx({ infraKind: 'iaas' }))).toBe(false)
  })

  it('shows the provider the alerts of every tenant cluster', async () => {
    expect(await isAlertVisibleToTenant(alert('theirs'), ctx({ tenantId: 'default', infraKind: 'provider' }))).toBe(true)
  })

  it('hides every Kubernetes alert without k8s.view, provider included', async () => {
    permMock.mockResolvedValue(new Response('no', { status: 403 }))
    expect(await isAlertVisibleToTenant(alert('mine'), ctx())).toBe(false)
    expect(await isAlertVisibleToTenant(alert('x'), ctx({ tenantId: 'default', infraKind: 'provider' }))).toBe(false)
  })

  it('is not stopped by a connection-scoped role, which grants no Kubernetes cluster', async () => {
    const rbacScope = { fullConnections: new Set(['conn-1']), nodesByConnection: new Map(), guestDerived: false }
    expect(await isAlertVisibleToTenant(alert('mine'), ctx({ rbacScope }))).toBe(true)
  })

  it('reads the clusters and the permission once for a whole list', async () => {
    const c = ctx()
    const verdicts = await Promise.all(Array.from({ length: 50 }, (_, i) => isAlertVisibleToTenant(alert(i % 2 ? 'mine' : 'theirs'), c)))
    expect(verdicts.filter(Boolean)).toHaveLength(25)
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(permMock).toHaveBeenCalledTimes(1)
  })

  it('leaves the Proxmox alerts to the usual gates', async () => {
    expect(await isAlertVisibleToTenant({ connection_id: 'conn-1', resource_type: 'node', resource: 'pve1' }, ctx())).toBe(false)
    expect(permMock).not.toHaveBeenCalled()
  })
})
