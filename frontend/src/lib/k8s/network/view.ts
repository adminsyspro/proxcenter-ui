// What the Network tab shows, put together from what was read in the cluster
// and the projects of the database: per namespace, whether it filters its
// inbound traffic, its project and the state of the project's isolation, its
// policies with their origin, and how many of its applications a policy
// protects. Pure (the route reads, this shapes); shared with the browser.

import { MANAGED_BY, POLICY_LABEL, type IsolatingPolicy, type PolicyKind } from '../traffic/policies'
import { ISOLATION_POLICY_NAME, isolationDrift, isolationSources, type IsolationDrift } from './isolation'
import { appProtection, clusterwideSelects, inboundState, type AppProtection, type InboundState } from './matrix'
import { isPresetName } from './presets'
import { systemNamespaces, type SystemSources } from './system'

/** Who wrote a policy: the project's isolation, another ProxCenter rule, someone else, or Cilium. */
export type PolicyOrigin = 'isolation' | 'proxcenter' | 'external' | 'cilium'

export interface PolicyRow {
  name: string
  kind: PolicyKind
  origin: PolicyOrigin
  ingress: boolean
  egress: boolean
  /** A rule of the Network tab: removable there by whoever writes in the namespace. */
  removable: boolean
}

export interface NamespaceRow {
  name: string
  labels: Record<string, string>
  project: { id: string; name: string; isolation: boolean } | null
  state: InboundState
  /** The project's isolation in this namespace; null without isolation. */
  isolation: IsolationDrift | null
  /** Its applications and those a policy protects; null when the workloads could not be read. */
  apps: AppProtection | null
  policies: PolicyRow[]
}

export interface NetworkView {
  namespaces: NamespaceRow[]
  /** The policies as the matrix reads them. */
  isolating: IsolatingPolicy[]
  /** What a project's isolation lets in besides the project: kube-system, the ingress and monitoring namespaces. */
  /** A project member is told the namespaces only, not the names of the workloads outside its projects. */
  system: { namespaces: string[]; ingress: { namespace: string; workload?: string }[] }
  /** Namespaces where the caller writes the rules of the tab. */
  editable: string[]
  /** Projects whose isolation the caller may write again. */
  reapply: string[]
  /** Kyverno's rule 8 keeps the isolation policies from being changed by anyone but ProxCenter. */
  guardedByKyverno: boolean
  truncated: boolean
  scope: 'cluster' | 'projects'
}

export interface ProjectNet { id: string; name: string; networkIsolation: boolean; namespaces: string[] }

interface RawPolicy { kind: PolicyKind; item: any }

function originOf(p: RawPolicy): PolicyOrigin {
  if (p.kind !== 'NetworkPolicy') return 'cilium'
  if (p.item?.metadata?.labels?.[POLICY_LABEL] !== MANAGED_BY) return 'external'
  return p.item?.metadata?.name === ISOLATION_POLICY_NAME ? 'isolation' : 'proxcenter'
}

function rowOf(p: RawPolicy, isolating: IsolatingPolicy[]): PolicyRow {
  const name = String(p.item?.metadata?.name ?? '')
  const namespace = p.item?.metadata?.namespace ?? null
  const found = isolating.filter(i => i.kind === p.kind && i.name === name && i.namespace === namespace)
  const origin = originOf(p)
  return {
    name, kind: p.kind, origin,
    ingress: found.some(i => i.ingress),
    egress: found.some(i => i.egress),
    removable: origin === 'proxcenter' && isPresetName(name),
  }
}

export function buildNetworkView(input: {
  namespaces: { name: string; labels: Record<string, string> }[]
  raw: RawPolicy[]
  isolating: IsolatingPolicy[]
  workloads: ReadonlyMap<string, { labels: string[] }> | null
  system: SystemSources
  projects: ProjectNet[]
  editable: (namespace: string) => boolean
  reapply: (projectId: string) => boolean
  guardedByKyverno: boolean
  truncated: boolean
  scope: 'cluster' | 'projects'
}): NetworkView {
  const byNamespace = new Map<string, ProjectNet>()
  for (const p of input.projects) for (const ns of p.namespaces) byNamespace.set(ns, p)
  const system = systemNamespaces(input.system)
  const apps = input.workloads ? appProtection(input.workloads, input.isolating) : null
  const namespaces = input.namespaces.map((ns): NamespaceRow => {
    const project = byNamespace.get(ns.name) ?? null
    const own = input.raw.filter(p => (p.item?.metadata?.namespace ?? null) === ns.name)
    const isolationItem = own.find(p => p.kind === 'NetworkPolicy' && p.item?.metadata?.name === ISOLATION_POLICY_NAME)?.item ?? null
    return {
      name: ns.name,
      labels: ns.labels,
      project: project ? { id: project.id, name: project.name, isolation: project.networkIsolation } : null,
      state: inboundState(ns.name, input.isolating),
      isolation: project?.networkIsolation ? isolationDrift(isolationItem, isolationSources(project.namespaces, system)) : null,
      apps: apps ? (apps.get(ns.name) ?? { total: 0, protected: 0 }) : null,
      policies: own.map(p => rowOf(p, input.isolating)).sort((a, b) => a.name.localeCompare(b.name)),
    }
  })
  const visible = new Set(namespaces.map(n => n.name))
  return {
    namespaces,
    // A clusterwide policy reaches a member only when it selects one of its namespaces.
    isolating: input.isolating.filter(p => (p.namespace === null
      ? input.scope === 'cluster' || [...visible].some(ns => clusterwideSelects(p, ns))
      : visible.has(p.namespace))),
    system: { namespaces: system, ingress: input.system.ingress.map(i => (input.scope === 'cluster' ? { namespace: i.namespace, workload: i.workload } : { namespace: i.namespace })) },
    editable: namespaces.filter(n => input.editable(n.name)).map(n => n.name),
    reapply: input.projects.filter(p => p.networkIsolation && input.reapply(p.id)).map(p => p.id),
    guardedByKyverno: input.guardedByKyverno,
    truncated: input.truncated,
    scope: input.scope,
  }
}
