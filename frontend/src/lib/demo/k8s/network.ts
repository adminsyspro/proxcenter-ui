/** Network tab of a demo cluster: its projects isolated, one rule added for the office network, the other namespaces open. */

import { isolationPolicy, isolationSources, NAMESPACE_NAME_LABEL } from '@/lib/k8s/network/isolation'
import { presetPolicy } from '@/lib/k8s/network/presets'
import { detectSystem, systemNamespaces } from '@/lib/k8s/network/system'
import { buildNetworkView, type NetworkView, type ProjectNet } from '@/lib/k8s/network/view'
import { isProtectedNamespace } from '@/lib/k8s/namespaces/spec'
import { isolatingPolicies } from '@/lib/k8s/traffic/policies'

import { demoNamespaces, type DemoK8sCluster } from './fleet'

export function demoNetwork(c: DemoK8sCluster, projects: ProjectNet[]): NetworkView {
  const workloads = new Map(c.apps.map(a => [
    `${a.namespace}/${a.name}`,
    { labels: [`app.kubernetes.io/name=${a.name}`], selector: { 'app.kubernetes.io/name': a.name } },
  ]))
  const system = detectSystem(workloads, new Set(projects.flatMap(p => p.namespaces)))
  const policies = projects.flatMap(p =>
    p.namespaces.map(ns => isolationPolicy(ns, p.name, isolationSources(p.namespaces, systemNamespaces(system)))))
  // A rule added from the tab, beside the isolation: the office reaches the payments API.
  if (projects.some(p => p.namespaces.includes('payments'))) {
    const rule = presetPolicy({ namespace: 'payments', preset: 'cidr', cidr: '10.10.0.0/16', ports: [{ protocol: 'TCP', port: 8080 }] }, {})
    if (rule.ok) policies.push(rule.policy)
  }
  return buildNetworkView({
    namespaces: demoNamespaces(c).map(name => ({ name, labels: { [NAMESPACE_NAME_LABEL]: name } })),
    raw: policies.map(item => ({ kind: 'NetworkPolicy', item })),
    isolating: isolatingPolicies({ networkPolicies: policies }),
    workloads,
    system,
    projects,
    editable: ns => !isProtectedNamespace(ns),
    reapply: () => true,
    guardedByKyverno: false,
    truncated: false,
    scope: 'cluster',
  })
}
