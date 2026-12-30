// Neutral module (client and server): the node quota of the ProxCenter
// Kubernetes add-on. Licensed per Kubernetes node, every tenant together; a
// refusal answers 403 with the contract body {error, licensed, used, requested}.
// Same rule as the orchestrator (license.K8sNodeQuotaAllows): removing or
// adding nothing is never refused, and a quantity of 0 allows no addition.

export const K8S_NODE_QUOTA_ERROR = 'K8S_NODE_QUOTA'
export const K8S_NODE_COUNT_UNAVAILABLE = 'k8s_node_count_unavailable'
/** The sentence the orchestrator answers its 503 with; the frontend routes answer the same. */
export const K8S_NODE_COUNT_UNAVAILABLE_MESSAGE = 'the Kubernetes nodes in use cannot be counted'

/** A cluster whose nodes cannot be counted (credentials refused, or the node list unreadable for another reason): never added blind. */
export const K8S_NODES_UNCOUNTABLE = 'k8s_nodes_uncountable'
/** The kubeconfig may not read the node list: the body names the identity to bind (`subject`). */
export const K8S_NODES_FORBIDDEN = 'k8s_nodes_forbidden'
/** The cluster did not answer: retry once it is reachable. */
export const K8S_CLUSTER_UNREACHABLE = 'k8s_cluster_unreachable'
/** A finished deployment whose run carries no node to count: it is not registered blind. */
export const K8S_RUN_NODES_UNKNOWN = 'k8s_run_nodes_unknown'

/** Share of the quantity from which the Kubernetes page warns. */
export const K8S_QUOTA_WARNING_RATIO = 0.8

export interface K8sNodeQuotaFigures {
  licensed: number
  used: number
  requested: number
}

export interface K8sNodeUsageFigures {
  licensed: number
  used: number
}

export type K8sQuotaLevel = 'ok' | 'warning' | 'full'

export function nodeQuotaAllows(licensed: number, used: number, requested: number): boolean {
  if (requested <= 0) return true
  return used + requested <= licensed
}

export function quotaLevel(licensed: number, used: number): K8sQuotaLevel {
  if (licensed <= 0 || used >= licensed) return 'full'
  return used >= licensed * K8S_QUOTA_WARNING_RATIO ? 'warning' : 'ok'
}

export function quotaRefusalBody(f: K8sNodeQuotaFigures): { error: typeof K8S_NODE_QUOTA_ERROR } & K8sNodeQuotaFigures {
  return { error: K8S_NODE_QUOTA_ERROR, licensed: f.licensed, used: f.used, requested: f.requested }
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The figures of a K8S_NODE_QUOTA refusal, or null for any other body. */
export function readQuotaRefusal(body: unknown): K8sNodeQuotaFigures | null {
  const b = body as { error?: unknown; licensed?: unknown; used?: unknown; requested?: unknown } | null
  if (!b || b.error !== K8S_NODE_QUOTA_ERROR) return null
  if (!isCount(b.licensed) || !isCount(b.used) || !isCount(b.requested)) return null
  return { licensed: b.licensed, used: b.used, requested: b.requested }
}

/** Whether a body says the nodes in use could not be counted (orchestrator 503 or a frontend route). */
export function isNodeCountUnavailable(body: unknown): boolean {
  const b = body as { error?: unknown; code?: unknown } | null | undefined
  return !!b && (b.code === K8S_NODE_COUNT_UNAVAILABLE || b.error === K8S_NODE_COUNT_UNAVAILABLE)
}

/** The usage figures a route answers, or null when the body does not carry them. */
export function readUsageFigures(body: unknown): K8sNodeUsageFigures | null {
  const b = body as { licensed?: unknown; used?: unknown } | null
  return b && isCount(b.licensed) && isCount(b.used) ? { licensed: b.licensed, used: b.used } : null
}

/**
 * What the node-quota route answers the caller: the figures (provider side),
 * or for a tenant only whether the licence is full.
 */
export function readUsage(body: unknown): { figures: K8sNodeUsageFigures | null; full: boolean } {
  const figures = readUsageFigures(body)
  if (figures) return { figures, full: quotaLevel(figures.licensed, figures.used) === 'full' }
  return { figures: null, full: (body as { full?: unknown } | null)?.full === true }
}

/** A refusal known before the call: with its figures, or only "the licence is full" (a tenant). */
export type K8sQuotaRefusal = K8sNodeQuotaFigures | { full: true }

/**
 * Nodes of a stored deployment request (control planes + workers), as the
 * orchestrator reads provisioning_runs.request_json; 0 when unreadable.
 */
export function requestNodeCount(requestJson: string | null | undefined): number {
  if (!requestJson) return 0
  try {
    const req = JSON.parse(requestJson) as { controlPlane?: unknown; workers?: unknown }
    return (Array.isArray(req?.controlPlane) ? req.controlPlane.length : 0) + (Array.isArray(req?.workers) ? req.workers.length : 0)
  } catch {
    return 0
  }
}
