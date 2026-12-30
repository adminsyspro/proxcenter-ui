// Which network policies isolate a workload: Kubernetes NetworkPolicies and
// Cilium's own (namespaced and clusterwide). A pod a policy selects for
// ingress only receives what some policy allows; for egress, it only sends
// what some policy allows. A flow is "allowed by a rule" when its destination
// is isolated for ingress or its source for egress, "unprotected" when
// neither is: it passes only because nothing filters it. Selectors are
// evaluated on the labels Hubble reports for each endpoint. Pure: no I/O.

export type PolicyKind = 'NetworkPolicy' | 'CiliumNetworkPolicy' | 'CiliumClusterwideNetworkPolicy'

/** The label ProxCenter puts on the NetworkPolicies it writes: only those can be replaced or removed from it. */
export const POLICY_LABEL = 'app.kubernetes.io/managed-by'
export const MANAGED_BY = 'proxcenter'

interface Requirement {
  key: string
  operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist'
  values: string[]
}

export interface LabelSelector {
  matchLabels: Record<string, string>
  matchExpressions: Requirement[]
}

/** A source an ingress rule lets in. */
export interface PolicyPeer {
  /** The namespaces it names; null for the policy's own namespace. */
  namespaces: LabelSelector | null
  /** The pods of those namespaces; null for all of them. */
  pods: LabelSelector | null
  /** An ipBlock: addresses, never a namespace. */
  cidr?: string
}

/** One ingress rule of a NetworkPolicy. */
export interface IngressRule {
  /** Null: from anywhere. An empty list lets nothing in. */
  from: PolicyPeer[] | null
  /** The rule names ports: only some of the traffic passes. */
  ports: boolean
}

export interface IsolatingPolicy {
  kind: PolicyKind
  name: string
  /** Null for a clusterwide policy. */
  namespace: string | null
  selector: LabelSelector
  ingress: boolean
  egress: boolean
  /** A NetworkPolicy ProxCenter wrote (its label says so). */
  managed?: boolean
  /** A NetworkPolicy's ingress rules; absent when not read (a Cilium policy, or a malformed rule). */
  ingressRules?: IngressRule[]
}

export interface Isolation {
  /** The policies isolating the workload, as "namespace/name" (or "name" for a clusterwide one). */
  ingress: string[]
  egress: string[]
  /** Those of them ProxCenter wrote, as "namespace/name"; absent when none. */
  managed?: string[]
}

/** "k8s:app" and "any:app" select the same label as "app": the source prefix of Cilium's labels is not compared. */
export function bareKey(key: string): string {
  const m = /^(k8s|any|container|reserved|cidr|unspec):(.*)$/.exec(key)
  return m ? m[2] : key
}

/** "k8s:app=cart" as app → cart; labels without a value map to "". */
export function labelMap(labels: string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const l of labels) {
    const at = l.indexOf('=')
    const key = bareKey(at < 0 ? l : l.slice(0, at))
    out.set(key, at < 0 ? '' : l.slice(at + 1))
  }
  return out
}

const OPERATORS = new Set(['In', 'NotIn', 'Exists', 'DoesNotExist'])

/** A selector as the API holds it; null for anything malformed (such a policy is left out, not guessed). */
export function parseSelector(raw: any): LabelSelector | null {
  if (raw === undefined || raw === null) return { matchLabels: {}, matchExpressions: [] }
  if (typeof raw !== 'object') return null
  const matchLabels: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw.matchLabels ?? {})) {
    if (typeof v !== 'string') return null
    matchLabels[bareKey(k)] = v
  }
  const matchExpressions: Requirement[] = []
  for (const e of Array.isArray(raw.matchExpressions) ? raw.matchExpressions : []) {
    if (typeof e?.key !== 'string' || !OPERATORS.has(e?.operator)) return null
    const values = Array.isArray(e.values) ? e.values.filter((v: unknown): v is string => typeof v === 'string') : []
    matchExpressions.push({ key: bareKey(e.key), operator: e.operator, values })
  }
  return { matchLabels, matchExpressions }
}

function meets(r: Requirement, labels: Map<string, string>): boolean {
  const has = labels.has(r.key)
  const value = labels.get(r.key) ?? ''
  if (r.operator === 'Exists') return has
  if (r.operator === 'DoesNotExist') return !has
  if (r.operator === 'In') return has && r.values.includes(value)
  return !has || !r.values.includes(value)
}

/** A selector that selects everything (`{}`). */
export const selectsAll = (sel: LabelSelector) => Object.keys(sel.matchLabels).length === 0 && sel.matchExpressions.length === 0

export function matches(sel: LabelSelector, labels: Map<string, string>): boolean {
  return Object.entries(sel.matchLabels).every(([k, v]) => labels.get(k) === v) && sel.matchExpressions.every(r => meets(r, labels))
}

const NAMESPACE_LABEL = 'io.kubernetes.pod.namespace'

function peer(raw: any): PolicyPeer | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.ipBlock) return typeof raw.ipBlock.cidr === 'string' ? { namespaces: null, pods: null, cidr: raw.ipBlock.cidr } : null
  const namespaces = raw.namespaceSelector === undefined ? null : parseSelector(raw.namespaceSelector)
  const pods = raw.podSelector === undefined ? null : parseSelector(raw.podSelector)
  if ((raw.namespaceSelector !== undefined && !namespaces) || (raw.podSelector !== undefined && !pods)) return null
  return { namespaces, pods }
}

/**
 * A NetworkPolicy's ingress rules; undefined when one is malformed. The client
 * library reads a rule's peers as `_from` (`from` is reserved), the API as `from`.
 */
function ingressRules(raw: unknown): IngressRule[] | undefined {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return undefined
  const out: IngressRule[] = []
  for (const rule of raw) {
    const list = rule?.from ?? rule?._from
    const ports = Array.isArray(rule?.ports) && rule.ports.length > 0
    if (list === undefined || list === null || (Array.isArray(list) && list.length === 0)) { out.push({ from: null, ports }); continue }
    if (!Array.isArray(list)) return undefined
    const peers = list.map(peer)
    if (peers.some(p => p === null)) return undefined
    out.push({ from: peers as PolicyPeer[], ports })
  }
  return out
}

function networkPolicy(item: any): IsolatingPolicy | null {
  const name = item?.metadata?.name
  const namespace = item?.metadata?.namespace
  const spec = item?.spec
  const selector = parseSelector(spec?.podSelector)
  if (typeof name !== 'string' || typeof namespace !== 'string' || !spec || !selector) return null
  // Without policyTypes, a NetworkPolicy is for ingress, and for egress too when it has egress rules.
  const types: unknown[] = Array.isArray(spec.policyTypes) ? spec.policyTypes : ['Ingress', ...(spec.egress ? ['Egress'] : [])]
  const managed = item?.metadata?.labels?.[POLICY_LABEL] === MANAGED_BY
  const ingress = types.includes('Ingress')
  const rules = ingress ? ingressRules(spec.ingress) : undefined
  return {
    kind: 'NetworkPolicy', name, namespace, selector, ingress, egress: types.includes('Egress'),
    ...(managed ? { managed } : {}), ...(rules ? { ingressRules: rules } : {}),
  }
}

/** A Cilium policy holds one rule in `spec` or several in `specs`: each with an endpoint selector. */
function ciliumPolicies(item: any, kind: 'CiliumNetworkPolicy' | 'CiliumClusterwideNetworkPolicy'): IsolatingPolicy[] {
  const name = item?.metadata?.name
  if (typeof name !== 'string') return []
  const namespace = kind === 'CiliumNetworkPolicy' && typeof item?.metadata?.namespace === 'string' ? item.metadata.namespace : null
  if (kind === 'CiliumNetworkPolicy' && !namespace) return []
  const rules: any[] = [item?.spec, ...(Array.isArray(item?.specs) ? item.specs : [])].filter(r => r && typeof r === 'object')
  const out: IsolatingPolicy[] = []
  for (const rule of rules) {
    // A host policy (nodeSelector) filters the nodes, not the pods.
    if (rule.nodeSelector || !rule.endpointSelector) continue
    const selector = parseSelector(rule.endpointSelector)
    if (!selector) continue
    const ingress = 'ingress' in rule || 'ingressDeny' in rule
    const egress = 'egress' in rule || 'egressDeny' in rule
    if (ingress || egress) out.push({ kind, name, namespace, selector, ingress, egress })
  }
  return out
}

/** Every policy that isolates pods, from the three lists (absent ones as empty). */
export function isolatingPolicies(lists: { networkPolicies?: any[]; cilium?: any[]; ciliumClusterwide?: any[] }): IsolatingPolicy[] {
  return [
    ...(lists.networkPolicies ?? []).map(networkPolicy).filter((p): p is IsolatingPolicy => p !== null),
    ...(lists.cilium ?? []).flatMap(i => ciliumPolicies(i, 'CiliumNetworkPolicy')),
    ...(lists.ciliumClusterwide ?? []).flatMap(i => ciliumPolicies(i, 'CiliumClusterwideNetworkPolicy')),
  ]
}

export function policyName(p: Pick<IsolatingPolicy, 'name' | 'namespace'>): string {
  return p.namespace ? `${p.namespace}/${p.name}` : p.name
}

/** The policies that isolate a pod of `namespace` with these labels. */
export function isolationOf(namespace: string, labels: Map<string, string>, policies: IsolatingPolicy[]): Isolation {
  const own = new Map(labels)
  own.set(NAMESPACE_LABEL, namespace)
  const out: Isolation = { ingress: [], egress: [] }
  const managed = new Set<string>()
  for (const p of policies) {
    if (p.namespace !== null && p.namespace !== namespace) continue
    if (!matches(p.selector, own)) continue
    if (p.ingress) out.ingress.push(policyName(p))
    if (p.egress) out.egress.push(policyName(p))
    if (p.managed) managed.add(policyName(p))
  }
  out.ingress.sort((a, b) => a.localeCompare(b))
  out.egress.sort((a, b) => a.localeCompare(b))
  if (managed.size) out.managed = [...managed].sort((a, b) => a.localeCompare(b))
  return out
}
