// What the network policies let in, namespace by namespace, read from the
// policies alone (no flow is observed): whether a namespace filters its
// inbound traffic, which namespace reaches which, and how many applications
// a policy protects. Pure: computed in the browser from what the Network tab
// reads, with the selector functions of the traffic view.

import { isolationOf, labelMap, matches, policyName, selectsAll, type IngressRule, type IsolatingPolicy, type PolicyPeer } from '../traffic/policies'
import { NAMESPACE_NAME_LABEL } from './isolation'

/** Rows and columns of the matrix per page. */
export const MATRIX_PAGE = 30

/**
 * From a source namespace to a destination: every pod reachable (`allowed`),
 * none (`denied`), some of them or on some ports only (`partial`), nothing
 * filters it (`unfiltered`), or a policy whose rules are not read (Cilium) filters it (`unknown`).
 */
export type Cell = 'allowed' | 'denied' | 'partial' | 'unfiltered' | 'unknown'

/** Whether a namespace filters its inbound traffic: no policy, a policy on every pod, on some. */
export type InboundState = 'open' | 'isolated' | 'partial'

export interface NamespaceLabels { name: string; labels: Record<string, string> }

type Reach = 0 | 1 | 2 // none, some, all

const nsLabels = (ns: NamespaceLabels) => new Map([...Object.entries(ns.labels), [NAMESPACE_NAME_LABEL, ns.name]])

function peerReach(p: PolicyPeer, src: NamespaceLabels, dst: string): Reach {
  if (p.cidr !== undefined) return 0
  const inNamespace = p.namespaces ? matches(p.namespaces, nsLabels(src)) : src.name === dst
  if (!inNamespace) return 0
  return !p.pods || selectsAll(p.pods) ? 2 : 1
}

function ruleReach(r: IngressRule, src: NamespaceLabels, dst: string): Reach {
  const reach: Reach = r.from === null ? 2 : (Math.max(0, ...r.from.map(p => peerReach(p, src, dst))) as Reach)
  return reach === 2 && r.ports ? 1 : reach
}

/** The policies that filter what comes into pods of `namespace`. */
export function inboundPolicies(namespace: string, policies: readonly IsolatingPolicy[]): IsolatingPolicy[] {
  return policies.filter(p => p.ingress && (p.namespace === namespace || (p.namespace === null && clusterwideSelects(p, namespace))))
}

/** A clusterwide (Cilium) policy selects pods of a namespace unless its selector names another one. */
export function clusterwideSelects(p: IsolatingPolicy, namespace: string): boolean {
  const ns = p.selector.matchLabels['io.kubernetes.pod.namespace']
  return ns === undefined || ns === namespace
}

export function inboundState(namespace: string, policies: readonly IsolatingPolicy[]): InboundState {
  const inbound = inboundPolicies(namespace, policies)
  if (inbound.length === 0) return 'open'
  return inbound.some(p => selectsAll(p.selector)) ? 'isolated' : 'partial'
}

/** What `src` reaches in `dst`, given the policies of the cluster. */
export function cell(src: NamespaceLabels, dst: string, policies: readonly IsolatingPolicy[]): Cell {
  const inbound = inboundPolicies(dst, policies)
  if (inbound.length === 0) return 'unfiltered'
  if (inbound.some(p => !p.ingressRules)) return 'unknown'
  const reach = Math.max(0, ...inbound.flatMap(p => (p.ingressRules ?? []).map(r => ruleReach(r, src, dst))))
  if (!inbound.some(p => selectsAll(p.selector))) return reach === 2 ? 'allowed' : 'partial'
  if (reach === 2) return 'allowed'
  return reach === 1 ? 'partial' : 'denied'
}

/** Why a cell is what it is: the policies that filter what comes into `dst`, and those of them that let `src` in. */
export interface CellReason {
  cell: Cell
  /** The inbound policies of the destination, as "namespace/name". */
  filtering: string[]
  /** Those that let the source in: wholly, or some pods or ports only. */
  allowing: { policy: string; whole: boolean }[]
}

export function explainCell(src: NamespaceLabels, dst: string, policies: readonly IsolatingPolicy[]): CellReason {
  const inbound = inboundPolicies(dst, policies)
  const allowing: CellReason['allowing'] = []
  for (const p of inbound) {
    const reach = Math.max(0, ...(p.ingressRules ?? []).map(r => ruleReach(r, src, dst)))
    if (reach > 0) allowing.push({ policy: policyName(p), whole: reach === 2 })
  }
  return { cell: cell(src, dst, policies), filtering: [...new Set(inbound.map(policyName))], allowing }
}

/** One page of the matrix: the sources of rows `rowPage`, the destinations of columns `colPage`. */
export function matrixPage(namespaces: readonly NamespaceLabels[], policies: readonly IsolatingPolicy[], rowPage: number, colPage: number, size = MATRIX_PAGE) {
  const rows = namespaces.slice(rowPage * size, (rowPage + 1) * size)
  const cols = namespaces.slice(colPage * size, (colPage + 1) * size)
  return { rows: rows.map(r => r.name), cols: cols.map(c => c.name), cells: rows.map(r => cols.map(c => cell(r, c.name, policies))) }
}

export const pageCount = (n: number, size = MATRIX_PAGE) => Math.max(1, Math.ceil(n / size))

/** A namespace of the matrix, with the project it belongs to, if any. */
export interface MatrixNamespace extends NamespaceLabels { project?: { name: string } | null }

const byName = (a: string, b: string) => a.localeCompare(b)

/** The namespaces project by project (by project name, then namespace name), those outside any project last. */
export function byProject<T extends MatrixNamespace>(namespaces: readonly T[]): T[] {
  return [...namespaces].sort((a, b) => {
    const pa = a.project?.name; const pb = b.project?.name
    if (pa !== pb) {
      if (pa === undefined) return 1
      if (pb === undefined) return -1
      return byName(pa, pb)
    }
    return byName(a.name, b.name)
  })
}

/** A run of consecutive namespaces of one project (null: outside any project), from index `start`. */
export interface Band { project: string | null; start: number; span: number }

/** The runs of one project in a list of namespaces, as the matrix labels its rows and columns. */
export function bands(names: readonly string[], projectOf: (namespace: string) => string | null): Band[] {
  const out: Band[] = []
  names.forEach((name, i) => {
    const project = projectOf(name)
    const last = out.at(-1)
    if (last && last.project === project) last.span++
    else out.push({ project, start: i, span: 1 })
  })
  return out
}

export interface AppProtection { total: number; protected: number }

/**
 * Per namespace, its applications (Deployments, StatefulSets, DaemonSets: their pod template labels, as the
 * traffic view lists them by "namespace/name") and those a policy isolates for ingress.
 */
export function appProtection(workloads: ReadonlyMap<string, { labels: string[] }>, policies: readonly IsolatingPolicy[]): Map<string, AppProtection> {
  const out = new Map<string, AppProtection>()
  for (const [key, w] of workloads) {
    const namespace = key.slice(0, key.indexOf('/'))
    const p = out.get(namespace) ?? { total: 0, protected: 0 }
    p.total++
    if (isolationOf(namespace, labelMap(w.labels), [...policies]).ingress.length > 0) p.protected++
    out.set(namespace, p)
  }
  return out
}

/** The share of protected applications, in whole percent; null without any. */
export const protectedPercent = (p: AppProtection | undefined) => (p && p.total > 0 ? Math.round((100 * p.protected) / p.total) : null)
