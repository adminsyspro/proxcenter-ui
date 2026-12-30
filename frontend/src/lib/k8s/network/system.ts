// The cluster's own namespaces a project's isolation still lets in: the ones
// running an ingress controller (the traffic its Ingresses bring) and a
// monitoring stack (the scrapes), recognised by the workloads' app name. Read
// from the workloads ProxCenter already lists for the traffic view. A
// workload's labels are its author's to choose: only namespaces outside every
// project count, else a project member would label a Deployment of its own
// "prometheus" and have its namespace let into the other projects. Pure.

import { labelMap } from '../traffic/policies'

/** The namespace that always gets in: Kubernetes' own (DNS, metrics, k3s's and RKE2's Traefik). */
export const KUBE_SYSTEM = 'kube-system'

/** `app.kubernetes.io/name` (or `app`) of the ingress controllers ProxCenter knows. */
const INGRESS_APPS = new Set([
  'traefik', 'rke2-traefik', 'ingress-nginx', 'rke2-ingress-nginx', 'nginx-ingress', 'haproxy-ingress', 'kubernetes-ingress',
  'kong', 'contour', 'envoy-gateway', 'istio-ingressgateway', 'cilium-ingress',
])
/** Those of a monitoring stack that scrapes the pods. */
const MONITORING_APPS = new Set(['prometheus', 'kube-prometheus-stack-prometheus', 'victoria-metrics-agent', 'vmagent', 'grafana-agent', 'alloy'])

export interface IngressController {
  namespace: string
  workload: string
  /** Its pods' selector: the "from the ingress" rule lets in those pods only. */
  selector: Record<string, string>
}

export interface SystemSources {
  ingress: IngressController[]
  monitoring: string[]
}

interface Workload { labels: string[]; selector: Record<string, string> | null }

const appOf = (labels: string[]) => {
  const m = labelMap(labels)
  return m.get('app.kubernetes.io/name') ?? m.get('app') ?? ''
}

/**
 * The ingress controllers and monitoring namespaces among the workloads ("namespace/name" to its labels and
 * selector), leaving out the namespaces of `projects` (those of every project of the cluster).
 */
export function detectSystem(workloads: Map<string, Workload> | null, projects: ReadonlySet<string> = new Set()): SystemSources {
  const ingress: IngressController[] = []
  const monitoring = new Set<string>()
  for (const [key, w] of workloads ?? []) {
    const at = key.indexOf('/')
    const namespace = key.slice(0, at)
    if (projects.has(namespace)) continue
    const app = appOf(w.labels)
    if (INGRESS_APPS.has(app) && w.selector) ingress.push({ namespace, workload: key.slice(at + 1), selector: w.selector })
    if (MONITORING_APPS.has(app)) monitoring.add(namespace)
  }
  ingress.sort((a, b) => `${a.namespace}/${a.workload}`.localeCompare(`${b.namespace}/${b.workload}`))
  return { ingress, monitoring: [...monitoring].sort((a, b) => a.localeCompare(b)) }
}

/** The namespaces outside the project that its isolation lets in: kube-system, the ingress and monitoring ones. */
export function systemNamespaces(s: SystemSources): string[] {
  return [...new Set([KUBE_SYSTEM, ...s.ingress.map(i => i.namespace), ...s.monitoring])].sort((a, b) => a.localeCompare(b))
}
