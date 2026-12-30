// VMIDs proposed by the wizard: the next free one Proxmox gives, then the
// following, to each node that has none yet (0). A VMID already set, typed or
// proposed earlier, is kept and never proposed twice; one another guest of
// the Proxmox cluster holds is skipped (Proxmox gives the lowest free VMID,
// the ones after it may be taken).

interface Numbered {
  vmid: number
}

/** The first VMID from `from` that is not in `held`. */
export function nextFreeVmid(from: number, held: ReadonlySet<number>): number {
  let v = from
  while (held.has(v)) v += 1
  return v
}

export function fillVmids<N extends Numbered>(
  nodes: { controlPlane: N[]; workers: N[] },
  next: number,
  held: number[] = [],
): { controlPlane: N[]; workers: N[]; next: number } {
  const taken = new Set([...held, ...[...nodes.controlPlane, ...nodes.workers].map(n => n.vmid).filter(v => v > 0)])
  let candidate = next
  const take = () => {
    candidate = nextFreeVmid(candidate, taken)
    taken.add(candidate)
    return candidate++
  }
  const fill = (list: N[]) => list.map(n => (n.vmid > 0 ? n : { ...n, vmid: take() }))
  const controlPlane = fill(nodes.controlPlane)
  const workers = fill(nodes.workers)
  return { controlPlane, workers, next: nextFreeVmid(candidate, taken) }
}
