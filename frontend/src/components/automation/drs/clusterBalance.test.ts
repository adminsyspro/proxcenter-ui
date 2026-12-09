import { describe, expect, it } from 'vitest'

import { clusterSpread, clusterStall, placementConstraintChip, spreadTone } from './clusterBalance'
import type { BalancingDomain } from './PlacementConstraintsCard'

const domain = (over: Partial<BalancingDomain> = {}): BalancingDomain => ({
  connection_id: 'c1',
  nodes: ['n1', 'n2', 'n3'],
  guests: 9,
  spread: 11.2,
  ...over
})

describe('clusterSpread', () => {
  it('reads the spread the engine measured, not a figure of its own', () => {
    expect(clusterSpread([domain()], 'c1')).toEqual({ spread: 11.2, domains: 1 })
  })

  it('takes the largest spread among multi-node domains and ignores single-node ones', () => {
    const domains = [
      domain({ nodes: ['n1'], spread: 0 }),
      domain({ nodes: ['n1', 'n2'], spread: 4 }),
      domain({ nodes: ['n2', 'n3'], spread: 9.5 }),
      domain({ connection_id: 'other', spread: 80 })
    ]

    expect(clusterSpread(domains, 'c1')).toEqual({ spread: 9.5, domains: 2 })
  })

  it('answers null when the engine published nothing usable for the cluster', () => {
    expect(clusterSpread([], 'c1')).toBeNull()
    expect(clusterSpread([domain({ nodes: ['n1'] })], 'c1')).toBeNull()
    expect(clusterSpread([domain({ connection_id: 'other' })], 'c1')).toBeNull()
  })
})

describe('spreadTone', () => {
  it('follows max_load_spread', () => {
    expect(spreadTone(6, 6)).toBe('success')
    expect(spreadTone(11.2, 6)).toBe('warning')
    expect(spreadTone(12, 6)).toBe('warning')
    expect(spreadTone(12.1, 6)).toBe('error')
  })

  it('stays neutral without a threshold', () => {
    expect(spreadTone(50, 0)).toBe('success')
  })
})

describe('clusterStall', () => {
  it('names the source nodes and counts reasons, most frequent first', () => {
    const stall = clusterStall(
      [domain({ stall: { source_nodes: ['RBX10-3'], reasons: { too_large: 2, local_disks: 7 } } })],
      'c1'
    )

    expect(stall).toEqual({
      sourceNodes: ['RBX10-3'],
      reasons: [
        { key: 'stallLocalDisks', count: 7 },
        { key: 'stallTooLarge', count: 2 }
      ]
    })
  })

  it('merges stalled domains, keeps unknown codes under stallOther and drops empty counts', () => {
    const stall = clusterStall(
      [
        domain({ nodes: ['n1', 'n2'], stall: { source_nodes: ['n2'], reasons: { cooldown: 1, newer_gate: 2 } } }),
        domain({ nodes: ['n1', 'n3'], stall: { source_nodes: ['n1'], reasons: { cooldown: 2, tag: 0 } } })
      ],
      'c1'
    )

    expect(stall).toEqual({
      sourceNodes: ['n1', 'n2'],
      reasons: [
        { key: 'stallCooldown', count: 3 },
        { key: 'stallOther', count: 2 }
      ]
    })
  })

  it('answers null when no domain of the cluster is stalled', () => {
    expect(clusterStall([domain()], 'c1')).toBeNull()
    expect(clusterStall([domain({ connection_id: 'other', stall: { source_nodes: ['x'], reasons: { tag: 1 } } })], 'c1')).toBeNull()
  })
})

describe('placementConstraintChip', () => {
  it('names the Proxmox HA rules when they alone shape placement (ui#1503)', () => {
    expect(placementConstraintChip(new Set(['haRule']))).toEqual({
      icon: 'ri-shield-check-line',
      labelKey: 'drsPage.placementConstrainedHa'
    })
  })

  it('keeps the network or storage wording when one of them narrows placement too', () => {
    expect(placementConstraintChip(new Set(['haRule', 'network'])).labelKey).toBe('drsPage.placementConstrainedSdn')
    expect(placementConstraintChip(new Set(['haRule', 'storage'])).labelKey).toBe('drsPage.placementConstrainedStorage')
  })

  it('keeps the wording and icon of network and storage constraints', () => {
    expect(placementConstraintChip(new Set(['network', 'storage']))).toEqual({
      icon: 'ri-git-branch-line',
      labelKey: 'drsPage.placementConstrainedBoth'
    })
    expect(placementConstraintChip(new Set(['network'])).icon).toBe('ri-git-branch-line')
    expect(placementConstraintChip(new Set(['storage']))).toEqual({
      icon: 'ri-hard-drive-2-line',
      labelKey: 'drsPage.placementConstrainedStorage'
    })
  })
})
