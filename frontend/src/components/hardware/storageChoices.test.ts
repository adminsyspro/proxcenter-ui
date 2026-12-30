import { describe, expect, it } from 'vitest'

import { isStorageOnNode, mergeStoragesByName, storageNodes } from './storageChoices'

describe('storageNodes', () => {
  it('reads the nodes list, else the single node, else nothing', () => {
    expect(storageNodes({ storage: 'ceph', node: 'pve1', nodes: ['pve1', 'pve2'] })).toEqual(['pve1', 'pve2'])
    expect(storageNodes({ storage: 'local', node: 'pve1', nodes: [] })).toEqual(['pve1'])
    expect(storageNodes({ storage: 'nfs' })).toEqual([])
  })
})

describe('isStorageOnNode', () => {
  it('offers a local storage on its own node only', () => {
    expect(isStorageOnNode({ storage: 'local', node: 'pve1', shared: false }, 'pve1')).toBe(true)
    expect(isStorageOnNode({ storage: 'local', node: 'pve1', shared: false }, 'pve2')).toBe(false)
  })

  it('leaves out a shared storage restricted to other nodes', () => {
    const ceph = { storage: 'ceph', node: 'pve1', nodes: ['pve1', 'pve2'], shared: true }

    expect(isStorageOnNode(ceph, 'pve2')).toBe(true)
    expect(isStorageOnNode(ceph, 'pve3')).toBe(false)
  })

  it('takes a shared storage that names no node as reachable, a local one as not', () => {
    expect(isStorageOnNode({ storage: 'nfs', shared: true }, 'pve1')).toBe(true)
    expect(isStorageOnNode({ storage: 'local' }, 'pve1')).toBe(false)
  })
})

describe('mergeStoragesByName', () => {
  it('keeps one row per name, in order, with every node that has it', () => {
    const rows = [
      { storage: 'nfs', nodes: ['pve2', 'pve1'], shared: true, type: 'nfs' },
      { storage: 'local', node: 'pve3', type: 'dir' },
      { storage: 'iso', node: 'pve1', type: 'dir' },
      { storage: 'local', node: 'pve1', type: 'dir' },
    ]

    expect(mergeStoragesByName(rows).map(s => [s.storage, s.type, s.nodes])).toEqual([
      ['nfs', 'nfs', ['pve1', 'pve2']],
      ['local', 'dir', ['pve1', 'pve3']],
      ['iso', 'dir', ['pve1']],
    ])
    expect(rows[1]).not.toHaveProperty('nodes')
  })
})
