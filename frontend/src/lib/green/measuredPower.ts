// Folds the measured power of nodes into the Green IT estimate (ui#1607).
//
// The estimate prices each node's CPU at tdpPerCore × cores × usage and its
// RAM at wattsPerGbRam × installed GiB. For a node whose RAPL counters could
// be read, that part is swapped for the measured package + DRAM power; the
// per-node overhead (disks, fans, power supplies) and the PUE stay as they
// are, since RAPL does not see them. Nodes without a measurement keep their
// estimate, so a cluster with none measured gets exactly the figures it had.

import type { NodePower } from './nodePower'

export type MeasuredPower = {
  /** Online nodes whose power was measured. */
  nodes: number
  /** Online nodes considered, measured or not. */
  totalNodes: number
  /** What the estimate gave the measured nodes for CPU and RAM, in W. */
  estimatedW: number
  /** What they measured instead (package + DRAM), in W. */
  measuredW: number
}

type NodeLoad = { node: string; cpu?: number; maxcpu?: number; maxmem?: number }
type Specs = { tdpPerCore: number; wattsPerGbRam: number }

const GIB = 1024 * 1024 * 1024

export function emptyMeasuredPower(): MeasuredPower {
  return { nodes: 0, totalNodes: 0, estimatedW: 0, measuredW: 0 }
}

/** The CPU and RAM part of the estimate for one node, as the cluster formula prices it. */
export function estimatedCpuRamW(node: NodeLoad, specs: Specs): number {
  return specs.tdpPerCore * (node.cpu || 0) * (node.maxcpu || 0) + specs.wattsPerGbRam * ((node.maxmem || 0) / GIB)
}

/** Adds one cluster's online nodes and their readings to the running total. */
export function addMeasuredNodes(acc: MeasuredPower, nodes: NodeLoad[], powers: Map<string, NodePower>, specs: Specs): void {
  acc.totalNodes += nodes.length

  for (const node of nodes) {
    const power = powers.get(node.node)

    if (!power?.available) continue
    acc.nodes++
    acc.estimatedW += estimatedCpuRamW(node, specs)
    acc.measuredW += power.watts
  }
}

/** The CPU and RAM watts of the fleet once the measured nodes replace their estimate. */
export function applyMeasuredPower(estimatedCpuRam: number, measured: MeasuredPower | undefined): number {
  if (!measured || measured.nodes === 0) return estimatedCpuRam

  return Math.max(measured.measuredW, estimatedCpuRam - measured.estimatedW + measured.measuredW)
}
