// Who sees the Kubernetes entry of the inventory, and what it reads. Without
// the add-on the entry stays (its upsell), nothing of Kubernetes is read.

export interface K8sSectionAccess {
  /** The Kubernetes entry of the tree. */
  showSection: boolean
  /** The clusters are listed (the add-on is held). */
  readClusters: boolean
  /** The entry opens on the add-on upsell. */
  upsell: boolean
}

export function k8sSectionAccess({ licensed, licenseLoading, canView }: { licensed: boolean; licenseLoading: boolean; canView: boolean }): K8sSectionAccess {
  return {
    showSection: canView,
    readClusters: canView && licensed,
    upsell: canView && !licenseLoading && !licensed,
  }
}

/** Without the add-on, a cluster selection (bookmark, shared link) lands on the Kubernetes entry, its upsell. */
export function lockedK8sSelection<S extends { type: string; id: string }>(selection: S, locked: boolean): S | { type: 'kubernetes-root'; id: 'kubernetes-root' } {
  if (locked && selection.type.startsWith('kubernetes-') && selection.type !== 'kubernetes-root') {
    return { type: 'kubernetes-root', id: 'kubernetes-root' }
  }
  return selection
}
