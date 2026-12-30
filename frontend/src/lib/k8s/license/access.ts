// Who sees the Kubernetes entry of the inventory, and what it reads. The
// add-on adds to the Enterprise edition: in Enterprise without it the entry
// stays (its upsell) and reads nothing; in Community it is hidden, like every
// Enterprise capability.

export interface K8sSectionAccess {
  /** The Kubernetes entry of the tree. */
  showSection: boolean
  /** The clusters are listed (the add-on is held). */
  readClusters: boolean
  /** The entry opens on the add-on upsell. */
  upsell: boolean
}

export function k8sSectionAccess({ licensed, licenseLoading, canView, enterprise }: { licensed: boolean; licenseLoading: boolean; canView: boolean; enterprise: boolean }): K8sSectionAccess {
  const shown = canView && (licenseLoading || enterprise || licensed)
  return {
    showSection: shown,
    readClusters: shown && licensed,
    upsell: shown && !licenseLoading && !licensed,
  }
}

type Fallback = { type: 'kubernetes-root'; id: 'kubernetes-root' } | { type: 'root'; id: 'root' }

/**
 * Without the add-on, a cluster selection (bookmark, shared link) lands on the
 * Kubernetes entry, its upsell; in Community (hidden), any Kubernetes
 * selection lands on the inventory root.
 */
export function lockedK8sSelection<S extends { type: string; id: string }>(selection: S, locked: boolean, hidden = false): S | Fallback {
  if (!locked || !selection.type.startsWith('kubernetes-')) return selection
  if (hidden) return { type: 'root', id: 'root' }
  if (selection.type !== 'kubernetes-root') return { type: 'kubernetes-root', id: 'kubernetes-root' }
  return selection
}
