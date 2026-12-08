// ProxCenter DRS rules that keep a deployed cluster's VMs apart: its
// control-plane VMs on distinct hosts (required), its workers spread when the
// DRS can (preferred). Set when the cluster is registered, followed when its
// workers change, removed with the cluster. The rule ids derive from the
// cluster id, so nothing is stored on our side; an operator may disable or
// edit a rule, which is rewritten only when the cluster's VMs change.

import { getOrchestratorClient, type AffinityRule } from '@/lib/orchestrator/client'
import type { WorkerLayout } from '@/lib/k8s/provisionOrchestrator'

export interface PlacedVm {
  vmid: number
  pveNode?: string
}

export interface ClusterRulesInput {
  clusterId: string
  clusterName: string
  connectionId: string
  controlPlane: PlacedVm[]
  workers: PlacedVm[]
}

type RuleBody = Omit<AffinityRule, 'from_tag' | 'from_pool' | 'from_proxmox_ha' | 'nodes'>

const ruleId = (clusterId: string, part: 'control-plane' | 'workers') => `k8s-${clusterId}-${part}`
const ruleIds = (clusterId: string) => [ruleId(clusterId, 'control-plane'), ruleId(clusterId, 'workers')]

/**
 * The rules a cluster gets: the control plane's when it has several VMs on
 * several hosts (an operator who put them on one host chose so: a required
 * rule would have the DRS move them), the workers' when there are several.
 */
export function clusterRules(c: ClusterRulesInput): RuleBody[] {
  const rule = (part: 'control-plane' | 'workers', required: boolean, vms: PlacedVm[]): RuleBody => ({
    id: ruleId(c.clusterId, part),
    name: `k8s-${c.clusterName}-${part}`,
    type: 'anti-affinity',
    connection_id: c.connectionId,
    enabled: true,
    required,
    vmids: vms.map(v => v.vmid),
  })
  const out: RuleBody[] = []
  const cpHosts = new Set(c.controlPlane.map(v => v.pveNode).filter(Boolean))
  if (c.controlPlane.length >= 2 && cpHosts.size >= 2) out.push(rule('control-plane', true, c.controlPlane))
  if (c.workers.length >= 2) out.push(rule('workers', false, c.workers))
  return out
}

const sorted = (v: number[]) => [...v].sort((x, y) => x - y).join(',')
const sameVms = (a: number[] = [], b: number[] = []) => sorted(a) === sorted(b)

/** Writes the cluster's rules whose VMs differ and deletes those it no longer needs. One rule list read. */
export async function syncClusterRules(c: ClusterRulesInput): Promise<void> {
  const client = getOrchestratorClient()
  if (!client) return
  const existing = new Map(((await client.getRules({ stored: true })).data ?? []).map(r => [r.id, r]))
  const wanted = clusterRules(c)
  for (const rule of wanted) {
    const current = existing.get(rule.id)
    if (!current || !sameVms(current.vmids, rule.vmids)) await client.createRule(rule)
  }
  for (const id of ruleIds(c.clusterId)) {
    if (existing.has(id) && !wanted.some(r => r.id === id)) await client.deleteRule(id)
  }
}

/** Deletes the rules of a cluster that goes. */
export async function removeClusterRules(clusterId: string): Promise<void> {
  const client = getOrchestratorClient()
  if (!client) return
  const ids = new Set(((await client.getRules({ stored: true })).data ?? []).map(r => r.id))
  for (const id of ruleIds(clusterId)) if (ids.has(id)) await client.deleteRule(id)
}

/** The rules input of a deployed cluster from its run layout (a node without a host is on the main one). */
export function rulesInputFromLayout(clusterId: string, clusterName: string, connectionId: string, layout: WorkerLayout): ClusterRulesInput {
  const place = (n: { vmid: number; pveNode?: string }) => ({ vmid: n.vmid, pveNode: n.pveNode || layout.pveNode })
  return { clusterId, clusterName, connectionId, controlPlane: layout.controlPlane.map(place), workers: layout.workers.map(place) }
}

/** syncClusterRules that never fails its caller: the rules are a help, the cluster works without them. */
export async function syncClusterRulesQuietly(c: ClusterRulesInput): Promise<void> {
  await syncClusterRules(c).catch((e: unknown) => {
    console.error(`[k8s-drs] the DRS rules of cluster ${c.clusterId} were not set:`, e instanceof Error ? e.message : 'unknown error')
  })
}
