/**
 * The node list a vDC keeps when it is saved: the nodes it already holds plus
 * every node the cluster lists now, in that order, without duplicates.
 *
 * Nothing is dropped: a node the live read misses (offline, or not returned
 * by the resources call) keeps hosting the vDC guests placed on it, and
 * removing it from the list would hide them from the tenant.
 */
export function mergeNodeLists(stored: readonly string[], live: readonly string[]): string[] {
  const merged: string[] = []
  const seen = new Set<string>()

  for (const name of [...stored, ...live]) {
    if (typeof name !== 'string' || name === '' || seen.has(name)) continue
    seen.add(name)
    merged.push(name)
  }

  return merged
}
