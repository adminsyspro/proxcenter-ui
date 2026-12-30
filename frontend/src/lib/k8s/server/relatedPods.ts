// The pods of a workload, for its drawer: one list by the workload's
// selector, capped. A failure only leaves the section out.

import type { K8sResourceKind, RelatedPod } from '../types'
import { labelSelectorString } from './detail'
import { podReason } from './resources'

export { RELATED_PODS_CAP } from '../drawerLimits'
import { RELATED_PODS_CAP } from '../drawerLimits'

export interface PodOwner { kind: K8sResourceKind; name: string; namespace: string }

type PodLister = { listNamespacedPod: (p: { namespace: string; labelSelector: string; limit: number }) => Promise<{ items?: any[]; metadata?: any }> }

const OWNER_KIND: Partial<Record<K8sResourceKind, string>> = { statefulset: 'StatefulSet', daemonset: 'DaemonSet', job: 'Job' }

/**
 * Whether the workload owns the pod, and not only selects it (another workload's selector may overlap):
 * a Deployment through its ReplicaSet "<name>-<pod-template-hash>", the others directly.
 */
function owns(owner: PodOwner, p: any): boolean {
  const refs: any[] = p.metadata?.ownerReferences ?? []
  if (owner.kind === 'deployment') {
    const hash = p.metadata?.labels?.['pod-template-hash']
    return !!hash && refs.some(r => r.kind === 'ReplicaSet' && r.name === `${owner.name}-${hash}`)
  }
  return refs.some(r => r.kind === OWNER_KIND[owner.kind] && r.name === owner.name)
}

function relatedPod(p: any): RelatedPod {
  const statuses: any[] = p.status?.containerStatuses ?? []
  const initStatuses: any[] = p.status?.initContainerStatuses ?? []
  // Native sidecars (init containers that keep running) count like containers, as kubectl does.
  const sidecars = new Set((p.spec?.initContainers ?? []).filter((c: any) => c.restartPolicy === 'Always').map((c: any) => c.name))
  const readyOnes = [...statuses, ...initStatuses.filter(s => sidecars.has(s.name))].filter(s => s.ready).length
  const reason = podReason(p)
  return {
    name: p.metadata?.name ?? '',
    namespace: p.metadata?.namespace ?? '',
    uid: p.metadata?.uid ?? '',
    phase: p.status?.phase ?? '',
    ready: `${readyOnes}/${(p.spec?.containers ?? []).length + sidecars.size}`,
    restarts: [...statuses, ...initStatuses].reduce((n, s) => n + (s.restartCount ?? 0), 0),
    ...(reason ? { reason } : {}),
  }
}

/** The pods of `owner` (picked by its selector, kept when it owns them), failing ones first; null when unreadable. */
export async function relatedPods(core: PodLister, owner: PodOwner, selector: any): Promise<{ pods: RelatedPod[]; truncated: boolean } | null> {
  const labelSelector = labelSelectorString(selector)
  if (!labelSelector) return null
  try {
    const list = await core.listNamespacedPod({ namespace: owner.namespace, labelSelector, limit: RELATED_PODS_CAP })
    const pods = (list.items ?? []).filter(p => owns(owner, p)).map(relatedPod)
    // Failing pods first: they are what the drawer is opened for.
    pods.sort((a, b) => Number(!!b.reason) - Number(!!a.reason))
    return { pods, truncated: !!list.metadata?._continue }
  } catch {
    return null
  }
}
