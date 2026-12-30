// Which storages a guest creation dialog offers, from the rows of
// GET /api/v1/connections/{id}/storage: one row per node for a local storage
// (`local` on every node), a single row carrying `nodes` for a shared one.
// Pure: no React, no fetch.

export type StorageRow = {
  storage: string
  node?: string
  nodes?: string[]
  shared?: boolean
}

/** Nodes a storage row stands for. */
export function storageNodes(s: StorageRow): string[] {
  if (Array.isArray(s.nodes) && s.nodes.length > 0) return s.nodes.filter(Boolean)

  return s.node ? [s.node] : []
}

/**
 * Whether a guest on `node` can use this storage. Being shared is not enough:
 * Proxmox can restrict a shared storage to some nodes of the cluster, and
 * `nodes` says which. A shared row that names no node is taken as reachable.
 */
export function isStorageOnNode(s: StorageRow, node: string): boolean {
  const nodes = storageNodes(s)

  return nodes.length > 0 ? nodes.includes(node) : !!s.shared
}

/** One row per storage name, in the order received, `nodes` being every node that has it. */
export function mergeStoragesByName<T extends StorageRow>(rows: readonly T[]): (T & { nodes: string[] })[] {
  const byName = new Map<string, T & { nodes: string[] }>()

  for (const row of rows) {
    const nodes = [...new Set([...(byName.get(row.storage)?.nodes ?? []), ...storageNodes(row)])]

    byName.set(row.storage, { ...(byName.get(row.storage) ?? row), nodes: nodes.sort((a, b) => a.localeCompare(b)) })
  }

  return [...byName.values()]
}
