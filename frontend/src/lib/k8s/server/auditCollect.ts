// Reads what the Kubernetes audit judges: 13 lists, each capped, with the
// guarded client and per-call deadline of the other cluster reads. Nothing is
// written; a list the credential may not read fails the whole collection
// (an audit that silently skips RBAC would read as compliant).

import { AppsV1Api, BatchV1Api, CoreV1Api, NetworkingV1Api, RbacAuthorizationV1Api, type KubeConfig } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import type { AuditBinding, AuditRole, AuditWorkload, ClusterInventory, NodeRestrictionResult } from '../audit/inventory'
import { nodeRestrictionFromPods } from '../audit/nodeRestriction'
import { probeNodeRestriction } from './nodeProbe'

export const AUDIT_LIST_CAP = 500
const PER_CALL_TIMEOUT_MS = 15_000

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }
type List = { items?: any[]; metadata?: { _continue?: string } }

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

const ownedByCronJob = (o: any) => (o?.metadata?.ownerReferences ?? []).some((r: any) => r?.kind === 'CronJob')
const meta = (o: any) => ({ namespace: String(o?.metadata?.namespace ?? ''), name: String(o?.metadata?.name ?? '') })

/** kubeadm and RKE2 label the API server pod component=kube-apiserver, some others k8s-app=kube-apiserver. */
const API_SERVER_SELECTORS = ['component=kube-apiserver', 'k8s-app=kube-apiserver']

async function apiServerFlags(core: CoreV1Api): Promise<NodeRestrictionResult | null> {
  for (const labelSelector of API_SERVER_SELECTORS) {
    const pods = await withDeadline(core.listNamespacedPod({ namespace: 'kube-system', labelSelector, limit: 20 }))
    const found = nodeRestrictionFromPods(pods?.items ?? [])
    if (found) return found
  }
  return null
}

/**
 * NodeRestriction: the API server's options when it runs as a pod in kube-system,
 * else the active test when the provider allowed it. Never fails the audit.
 */
async function readNodeRestriction(core: CoreV1Api, kc: KubeConfig | undefined, activeProbe: boolean): Promise<NodeRestrictionResult> {
  try {
    const fromFlags = await apiServerFlags(core)
    if (fromFlags) return fromFlags
    if (!activeProbe) return { state: 'unknown', reason: 'no_apiserver_pod' }
    const node = (await withDeadline(core.listNode({ limit: 1 })))?.items?.[0]?.metadata?.name
    if (!node) return { state: 'unknown', reason: 'no_node' }
    if (!kc) return { state: 'unknown', reason: 'error' }
    return await withDeadline(probeNodeRestriction(kc, node))
  } catch {
    return { state: 'unknown', reason: 'error' }
  }
}

export async function collectClusterInventory(input: BuildKubeClientInput, opts: { activeProbe?: boolean } = {}): Promise<OpResult<ClusterInventory>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  const apps = built.makeApiClient(AppsV1Api)
  const batch = built.makeApiClient(BatchV1Api)
  const net = built.makeApiClient(NetworkingV1Api)
  const rbac = built.makeApiClient(RbacAuthorizationV1Api)
  const q = { limit: AUDIT_LIST_CAP }
  const calls: Record<string, () => Promise<List>> = {
    deployments: () => apps.listDeploymentForAllNamespaces(q),
    statefulsets: () => apps.listStatefulSetForAllNamespaces(q),
    daemonsets: () => apps.listDaemonSetForAllNamespaces(q),
    cronjobs: () => batch.listCronJobForAllNamespaces(q),
    jobs: () => batch.listJobForAllNamespaces(q),
    pods: () => core.listPodForAllNamespaces(q),
    namespaces: () => core.listNamespace(q),
    networkpolicies: () => net.listNetworkPolicyForAllNamespaces(q),
    serviceaccounts: () => core.listServiceAccountForAllNamespaces(q),
    clusterroles: () => rbac.listClusterRole(q),
    clusterrolebindings: () => rbac.listClusterRoleBinding(q),
    roles: () => rbac.listRoleForAllNamespaces(q),
    rolebindings: () => rbac.listRoleBindingForAllNamespaces(q),
  }
  try {
    const names = Object.keys(calls)
    const [lists, nodeRestriction] = await Promise.all([
      Promise.all(names.map(n => withDeadline(calls[n]()))),
      readNodeRestriction(core, built.kc, opts.activeProbe === true),
    ])
    const by: Record<string, any[]> = {}
    const truncated: string[] = []
    names.forEach((n, i) => {
      by[n] = lists[i]?.items ?? []
      if (lists[i]?.metadata?._continue) truncated.push(n)
    })
    const workloads: AuditWorkload[] = [
      ...by.deployments.map(o => ({ kind: 'Deployment' as const, ...meta(o), spec: o?.spec?.template?.spec })),
      ...by.statefulsets.map(o => ({ kind: 'StatefulSet' as const, ...meta(o), spec: o?.spec?.template?.spec })),
      ...by.daemonsets.map(o => ({ kind: 'DaemonSet' as const, ...meta(o), spec: o?.spec?.template?.spec })),
      ...by.cronjobs.map(o => ({ kind: 'CronJob' as const, ...meta(o), spec: o?.spec?.jobTemplate?.spec?.template?.spec })),
      ...by.jobs.filter(o => !ownedByCronJob(o)).map(o => ({ kind: 'Job' as const, ...meta(o), spec: o?.spec?.template?.spec })),
      // A pod no controller owns is its own workload; the others are judged through their template.
      ...by.pods.filter(o => !(o?.metadata?.ownerReferences ?? []).length).map(o => ({ kind: 'Pod' as const, ...meta(o), spec: o?.spec })),
    ]
    const roles: AuditRole[] = [
      ...by.clusterroles.map(o => ({ kind: 'ClusterRole' as const, name: meta(o).name, rules: o?.rules ?? [] })),
      ...by.roles.map(o => ({ kind: 'Role' as const, ...meta(o), rules: o?.rules ?? [] })),
    ]
    const binding = (kind: AuditBinding['kind'], o: any): AuditBinding => ({
      kind,
      ...(kind === 'RoleBinding' ? { namespace: meta(o).namespace } : {}),
      name: meta(o).name,
      roleRef: { kind: String(o?.roleRef?.kind ?? ''), name: String(o?.roleRef?.name ?? '') },
      subjects: (o?.subjects ?? []).map((s: any) => ({ kind: String(s?.kind ?? ''), name: String(s?.name ?? ''), ...(s?.namespace ? { namespace: String(s.namespace) } : {}) })),
    })
    return {
      ok: true,
      value: {
        workloads,
        namespaces: by.namespaces.map(o => ({ name: meta(o).name, labels: o?.metadata?.labels ?? {} })),
        networkPolicyNamespaces: [...new Set(by.networkpolicies.map(o => meta(o).namespace))],
        serviceAccounts: by.serviceaccounts.map(o => ({ ...meta(o), ...(typeof o?.automountServiceAccountToken === 'boolean' ? { automount: o.automountServiceAccountToken } : {}) })),
        roles,
        bindings: [...by.clusterrolebindings.map(o => binding('ClusterRoleBinding', o)), ...by.rolebindings.map(o => binding('RoleBinding', o))],
        truncated,
        nodeRestriction,
      },
    }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
