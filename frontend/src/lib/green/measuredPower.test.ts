import { describe, expect, it } from 'vitest'

import { addMeasuredNodes, applyMeasuredPower, emptyMeasuredPower, estimatedCpuRamW } from './measuredPower'
import type { NodePower } from './nodePower'

const GIB = 1024 ** 3
const SPECS = { tdpPerCore: 10, wattsPerGbRam: 0.375 }

describe('estimatedCpuRamW', () => {
  it('prices a node like the cluster formula: TDP × cores × usage plus watts per GiB', () => {
    // The lab bare metal: 48 threads at 20.9 %, 251 GiB.
    expect(estimatedCpuRamW({ node: 'ns', cpu: 0.209, maxcpu: 48, maxmem: 251 * GIB }, SPECS)).toBeCloseTo(100.32 + 94.125)
  })

  it('treats missing fields as zero', () => {
    expect(estimatedCpuRamW({ node: 'ns' }, SPECS)).toBe(0)
  })
})

describe('addMeasuredNodes', () => {
  it('counts every online node and swaps only the measured ones', () => {
    const acc = emptyMeasuredPower()
    const powers = new Map<string, NodePower>([
      ['a', { available: true, packageW: 100, dramW: 20, watts: 120 }],
      ['b', { available: false, reason: 'no-rapl' }],
    ])

    addMeasuredNodes(acc, [
      { node: 'a', cpu: 0.5, maxcpu: 10, maxmem: 8 * GIB },
      { node: 'b', cpu: 0.5, maxcpu: 10, maxmem: 8 * GIB },
      { node: 'c', cpu: 0.5, maxcpu: 10, maxmem: 8 * GIB },
    ], powers, SPECS)

    expect(acc).toEqual({ nodes: 1, totalNodes: 3, estimatedW: 50 + 3, measuredW: 120 })
  })

  it('accumulates across clusters', () => {
    const acc = emptyMeasuredPower()
    const ok: NodePower = { available: true, packageW: 10, dramW: 0, watts: 10 }

    addMeasuredNodes(acc, [{ node: 'x', cpu: 0, maxcpu: 4, maxmem: 0 }], new Map([['x', ok]]), SPECS)
    addMeasuredNodes(acc, [{ node: 'y', cpu: 0, maxcpu: 4, maxmem: 0 }], new Map(), SPECS)

    expect(acc).toEqual({ nodes: 1, totalNodes: 2, estimatedW: 0, measuredW: 10 })
  })
})

describe('applyMeasuredPower', () => {
  it('keeps the estimate when nothing was measured', () => {
    expect(applyMeasuredPower(194, undefined)).toBe(194)
    expect(applyMeasuredPower(194, { nodes: 0, totalNodes: 3, estimatedW: 0, measuredW: 0 })).toBe(194)
  })

  it('replaces the estimate of the measured nodes by their reading', () => {
    // Fleet estimate 300 W, of which 194 W for the measured node that reads 149 W.
    expect(applyMeasuredPower(300, { nodes: 1, totalNodes: 2, estimatedW: 194, measuredW: 149 })).toBeCloseTo(255)
  })

  it('never goes below what was measured', () => {
    expect(applyMeasuredPower(10, { nodes: 1, totalNodes: 1, estimatedW: 50, measuredW: 30 })).toBe(30)
  })
})
