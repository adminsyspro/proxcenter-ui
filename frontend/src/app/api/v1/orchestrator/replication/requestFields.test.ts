// Every Site Recovery route forwards the fields it knows: the cluster checked
// is the cluster the orchestrator reads.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ call: vi.fn() }))

vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, PERMISSIONS: { AUTOMATION_VIEW: 'automation.view', AUTOMATION_MANAGE: 'automation.manage' } }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: async () => 'acme', getTenantConnectionIds: async () => new Set(['own', 'dr']) }))
vi.mock('@/lib/orchestrator/planTenantScope', () => ({ checkPlanTenantScope: async () => ({ denied: null, plan: {} }) }))
vi.mock('@/lib/orchestrator/replicationScope', () => ({
  getReplicationScope: async () => ({}), scopeReplicationItems: (x: unknown) => x, itemForAction: (x: unknown) => x,
}))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/orchestrator/client', async orig => ({
  ...(await orig<typeof import('@/lib/orchestrator/client')>()),
  getOrchestratorClient: () => new Proxy({}, {
    get: (_t, name: string) => async (...args: unknown[]) => { if (!name.startsWith('get')) m.call(name, ...args); return { data: { id: 'x' } } },
  }),
}))

import { POST as checkSsh } from './check-ssh/route'
import { POST as startVm } from './emergency/start-vm/route'
import { POST as stopVm } from './emergency/stop-vm/route'
import { POST as createJob } from './jobs/route'
import { PUT as updateJob } from './jobs/[id]/route'
import { POST as failover } from './plans/[id]/failover/route'
import { PUT as updatePlan } from './plans/[id]/route'
import { POST as testFailover } from './plans/[id]/test-failover/route'
import { POST as createPlan } from './plans/route'
import { POST as preflight } from './preflight/route'
import { POST as deleteSnapshots } from './snapshots/route'

const clusters = { source_cluster: 'own', target_cluster: 'dr' }
const item = { cluster_id: 'own', pool: 'p', image: 'i', snapshot: 's' }
const post = (handler: unknown, body: unknown) => callRoute(handler as any, { method: 'POST', body, params: { id: 'j1' } } as any)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('another spelling of a known field', () => {
  it.each([
    ['job creation', createJob, { ...clusters, Source_Cluster: 'foreign' }],
    ['job creation, alone', createJob, { Source_Cluster: 'foreign', target_cluster: 'dr' }],
    ['job creation, nested', createJob, { ...clusters, schedule_spec: { mode: 'daily', MODE: 'hourly' } }],
    ['job update', updateJob, { vm_ids: [1], VM_IDS: [2] }],
    ['plan creation', createPlan, { ...clusters, TARGET_CLUSTER: 'foreign' }],
    ['plan update, nested', updatePlan, { vms: [{ vm_id: 1, VM_ID: 2 }] }],
    ['preflight', preflight, { ...clusters, Target_Cluster: 'foreign' }],
    ['SSH check', checkSsh, { ...clusters, Target_Cluster: 'foreign' }],
    ['snapshot deletion', deleteSnapshots, { items: [{ ...item, Cluster_ID: 'foreign' }] }],
    ['snapshot deletion, list', deleteSnapshots, { items: [item], Items: [{ ...item, cluster_id: 'foreign' }] }],
    ['DR start', startVm, { vm_id: 1, target_cluster: 'dr', Target_Cluster: 'foreign' }],
    ['DR stop', stopVm, { vm_id: 1, target_cluster: 'dr', ['Target_Clu\u017Fter']: 'foreign' }],
    ['failover', failover, { restore_points: {}, Restore_Points: { 1: 'x' } }],
    ['test failover', testFailover, { network_isolated: true, Network_Isolated: false }],
  ])('is refused: %s', async (_label, handler, body) => {
    expect((await post(handler, body)).status).toBe(400)
    expect(m.call).not.toHaveBeenCalled()
  })
})

describe('the fields of a request', () => {
  it('reach the orchestrator, the unknown ones do not', async () => {
    const job = { ...clusters, vm_ids: [1], network_mapping: { vmbr0: 'vmbr1' }, schedule_spec: { mode: 'daily', times: ['01:00'] } }
    expect((await post(createJob, { ...job, install_pv: true })).status).toBe(200)
    expect(m.call).toHaveBeenLastCalledWith('createReplicationJob', job)

    await post(deleteSnapshots, { items: [item, { ...item, cluster_id: 'foreign' }] })
    expect(m.call).toHaveBeenLastCalledWith('deleteMirrorSnapshots', [item])

    await post(testFailover, { network_isolated: false, restore_points: { 100: 'snap' } })
    expect(m.call).toHaveBeenLastCalledWith('testFailover', 'j1', { network_isolated: false, restore_points: { 100: 'snap' } })
  })

  it('may be absent for a failover', async () => {
    for (const [handler, name] of [[failover, 'executeFailover'], [testFailover, 'testFailover']] as const) {
      expect((await post(handler, undefined)).status).toBe(200)
      expect(m.call).toHaveBeenLastCalledWith(name, 'j1', undefined)
    }
  })
})
