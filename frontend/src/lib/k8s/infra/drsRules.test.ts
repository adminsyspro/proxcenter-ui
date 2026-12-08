import { beforeEach, describe, expect, it, vi } from 'vitest'

const getRules = vi.fn()
const createRule = vi.fn()
const deleteRule = vi.fn()
vi.mock('@/lib/orchestrator/client', () => ({
  getOrchestratorClient: () => ({ getRules, createRule, deleteRule }),
}))

import { clusterRules, removeClusterRules, rulesInputFromLayout, syncClusterRules, syncClusterRulesQuietly } from './drsRules'

const cp = [{ vmid: 101, pveNode: 'pve1' }, { vmid: 102, pveNode: 'pve2' }, { vmid: 103, pveNode: 'pve3' }]
const workers = [{ vmid: 201, pveNode: 'pve1' }, { vmid: 202, pveNode: 'pve2' }]

beforeEach(() => {
  getRules.mockReset().mockResolvedValue({ data: [] })
  createRule.mockReset().mockResolvedValue({ data: {} })
  deleteRule.mockReset().mockResolvedValue({ data: {} })
})

describe('clusterRules', () => {
  it('keeps the control plane apart (required) and spreads the workers (preferred)', () => {
    const rules = clusterRules({ clusterId: 'c1', clusterName: 'prod', connectionId: 'conn-a', controlPlane: cp, workers })
    expect(rules).toEqual([
      { id: 'k8s-c1-control-plane', name: 'k8s-prod-control-plane', type: 'anti-affinity', connection_id: 'conn-a', enabled: true, required: true, vmids: [101, 102, 103] },
      { id: 'k8s-c1-workers', name: 'k8s-prod-workers', type: 'anti-affinity', connection_id: 'conn-a', enabled: true, required: false, vmids: [201, 202] },
    ])
  })

  it('sets no rule for a single node, nor for a control plane the operator put on one host', () => {
    const oneHost = cp.map(n => ({ ...n, pveNode: 'pve1' }))
    expect(clusterRules({ clusterId: 'c1', clusterName: 'p', connectionId: 'a', controlPlane: oneHost, workers: workers.slice(0, 1) })).toEqual([])
  })
})

describe('syncClusterRules', () => {
  const input = { clusterId: 'c1', clusterName: 'prod', connectionId: 'conn-a', controlPlane: cp, workers }

  it('writes the rules that differ and deletes those no longer wanted', async () => {
    getRules.mockResolvedValue({ data: [
      { id: 'k8s-c1-control-plane', name: 'k8s-prod-control-plane', type: 'anti-affinity', connection_id: 'conn-a', enabled: true, required: true, vmids: [101, 102, 103] },
      { id: 'k8s-c1-workers', name: 'k8s-prod-workers', type: 'anti-affinity', connection_id: 'conn-a', enabled: true, required: false, vmids: [201] },
      { id: 'someone-else', vmids: [1] },
    ] })
    await syncClusterRules(input)
    // The stored rules only: listing every rule reads every Proxmox connection.
    expect(getRules).toHaveBeenCalledWith({ stored: true })
    expect(createRule).toHaveBeenCalledTimes(1)
    expect(createRule.mock.calls[0][0]).toMatchObject({ id: 'k8s-c1-workers', vmids: [201, 202] })

    getRules.mockResolvedValue({ data: [{ id: 'k8s-c1-workers', vmids: [201, 202] }] })
    createRule.mockClear()
    await syncClusterRules({ ...input, workers: workers.slice(0, 1) })
    expect(deleteRule).toHaveBeenCalledWith('k8s-c1-workers')
    expect(deleteRule).not.toHaveBeenCalledWith('someone-else')
  })

  it('keeps an operator who disabled a rule: a rule is rewritten only when its VMs change', async () => {
    getRules.mockResolvedValue({ data: [
      { id: 'k8s-c1-control-plane', enabled: false, required: true, vmids: [103, 102, 101] },
      { id: 'k8s-c1-workers', enabled: true, required: false, vmids: [201, 202] },
    ] })
    await syncClusterRules(input)
    expect(createRule).not.toHaveBeenCalled()
  })
})

describe('removeClusterRules', () => {
  it('deletes the cluster rules that exist', async () => {
    getRules.mockResolvedValue({ data: [{ id: 'k8s-c1-workers' }, { id: 'k8s-c2-workers' }] })
    await removeClusterRules('c1')
    expect(getRules).toHaveBeenCalledWith({ stored: true })
    expect(deleteRule.mock.calls).toEqual([['k8s-c1-workers']])
  })
})

describe('rulesInputFromLayout', () => {
  it('puts a node without a host on the main one', () => {
    const layout = { controlPlane: [{ name: 'a', ip: '', vmid: 1, pveNode: 'pve2' }, { name: 'b', ip: '', vmid: 2 }], workers: [], pveNode: 'pve1' } as any
    expect(rulesInputFromLayout('c1', 'p', 'conn', layout).controlPlane).toEqual([{ vmid: 1, pveNode: 'pve2' }, { vmid: 2, pveNode: 'pve1' }])
  })
})

describe('syncClusterRulesQuietly', () => {
  it('swallows an orchestrator failure', async () => {
    getRules.mockRejectedValue(new Error('down'))
    await expect(syncClusterRulesQuietly({ clusterId: 'c1', clusterName: 'p', connectionId: 'a', controlPlane: cp, workers })).resolves.toBeUndefined()
  })
})
