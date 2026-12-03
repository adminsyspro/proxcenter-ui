/**
 * Runs fn on each item one after the other, never at once: the Proxmox API
 * answers with three workers, a cluster's Helm operations go one at a time,
 * and a small control plane tires under a burst of writes. Stops at the
 * first failure.
 */
export function inOrder<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  return items.reduce<Promise<R[]>>(
    (done, item, i) => done.then(async out => {
      out.push(await fn(item, i))
      return out
    }),
    Promise.resolve([]),
  )
}
