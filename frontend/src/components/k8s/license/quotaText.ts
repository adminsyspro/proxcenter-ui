// The words of a K8S add-on quota refusal, shared by the deploy wizard, the
// add-workers dialog, the import dialog and the registration of a deployed run.

import {
  K8S_CLUSTER_UNREACHABLE, K8S_NODE_QUOTA_ERROR, K8S_NODES_FORBIDDEN, K8S_NODES_UNCOUNTABLE, K8S_RUN_NODES_UNKNOWN, isNodeCountUnavailable, nodeQuotaAllows, readQuotaRefusal,
  type K8sNodeUsageFigures, type K8sQuotaRefusal,
} from '@/lib/k8s/license/nodeQuota'

/** The refusals of a cluster whose nodes cannot be counted, by code: their text key. */
const CODE_TEXT: Record<string, string> = {
  [K8S_NODES_UNCOUNTABLE]: 'nodesUncountable',
  [K8S_NODES_FORBIDDEN]: 'nodesForbidden',
  [K8S_CLUSTER_UNREACHABLE]: 'clusterUnreachable',
  [K8S_RUN_NODES_UNKNOWN]: 'runNodesUnknown',
}

// A root translator (useTranslations() without a namespace).
type Translate = (key: any, values?: any) => string

/** A refusal with its figures (provider side), or without them (a tenant: the licence is full). */
export function quotaRefusalText(t: Translate, r: K8sQuotaRefusal): string {
  if (!('licensed' in r)) return t('kubernetes.nodeQuota.refusedFull')
  return t('kubernetes.nodeQuota.refused', { requested: r.requested, used: r.used, licensed: r.licensed, total: r.used + r.requested })
}

/** The text of a quota refusal, of a node count that cannot be read or of a cluster whose nodes cannot be counted; null otherwise. */
export function nodeQuotaErrorText(t: Translate, body: unknown): string | null {
  const refusal = readQuotaRefusal(body)
  if (refusal) return quotaRefusalText(t, refusal)
  if ((body as { error?: unknown } | null)?.error === K8S_NODE_QUOTA_ERROR) return quotaRefusalText(t, { full: true })
  if (isNodeCountUnavailable(body)) return t('kubernetes.nodeQuota.countUnavailable')
  const code = (body as { error?: unknown } | null)?.error
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(CODE_TEXT, code)) return t(`kubernetes.nodeQuota.${CODE_TEXT[code]}`)
  return null
}

/**
 * Before the call: the refusal the known figures already make, or, without
 * figures (a tenant), an addition while the licence is said full; null when
 * nothing is known against it (the call decides).
 */
export function precheckRefusal(figures: K8sNodeUsageFigures | null, requested: number, full = false): K8sQuotaRefusal | null {
  if (!figures) return full && requested > 0 ? { full: true } : null
  return nodeQuotaAllows(figures.licensed, figures.used, requested) ? null : { ...figures, requested }
}
