import { describe, it, expect } from 'vitest'

import { visibleConnectionNames } from './connectionNames'

describe('visibleConnectionNames', () => {
  it('keeps the connections the nodes expose, named by the nodes', () => {
    const names = visibleConnectionNames({
      clusters: [{ id: 'c1', name: 'Cluster one' }, { id: 'c9', name: 'Hidden' }],
      nodes: [
        { connectionId: 'c1', connection: 'PVE-PROD' },
        { connId: 'c2', connName: 'PVE-DR' },
        { connectionId: 'c1', connection: 'ignored, already named' },
        {},
      ],
    })

    expect([...names]).toEqual([['c1', 'PVE-PROD'], ['c2', 'PVE-DR']])
  })

  it('borrows the cluster name for a connection its nodes left unnamed', () => {
    const names = visibleConnectionNames({ clusters: [{ id: 'c3', name: 'Named' }, { id: 'c4' }], nodes: [{ connId: 'c3' }, { connId: 'c4' }] })

    expect([...names]).toEqual([['c3', 'Named'], ['c4', 'c4']])
  })

  it('is empty without data', () => {
    expect(visibleConnectionNames(null).size).toBe(0)
  })
})
