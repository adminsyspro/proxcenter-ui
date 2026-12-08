import { describe, expect, it } from 'vitest'

import { nodesWaiting, pendingRows } from './pendingNodes'

const ready = (name: string, r = 'True') => ({ name, summary: { ready: r } })

describe('nodesWaiting', () => {
  it('names the expected nodes not listed yet, or listed but not ready', () => {
    const expected = [{ name: 'dev-worker-1', ip: '10.0.0.5' }, { name: 'dev-worker-2', ip: '10.0.0.6' }, { name: 'dev-cp-1', ip: '10.0.0.2' }]
    expect(nodesWaiting(expected, [ready('dev-cp-1'), ready('dev-worker-2', 'False')])).toEqual([
      { name: 'dev-worker-1', ip: '10.0.0.5' }, { name: 'dev-worker-2', ip: '10.0.0.6' },
    ])
    expect(nodesWaiting(expected, [ready('dev-cp-1'), ready('dev-worker-1'), ready('dev-worker-2')])).toEqual([])
  })
})

describe('pendingRows', () => {
  // A worker whose VM is being created shows in the Nodes table at once,
  // as a row waiting for it, until Kubernetes lists the node itself.
  it('adds a waiting worker row for each pending node the table does not list yet', () => {
    const rows = pendingRows([{ name: 'dev-worker-1', ip: '10.0.0.5' }, { name: 'dev-worker-2', ip: '10.0.0.6' }], [{ name: 'dev-worker-2' }])
    expect(rows).toEqual([{
      kind: 'Node', name: 'dev-worker-1', uid: 'pending:dev-worker-1', createdAt: '', pending: true,
      summary: { ready: '', roles: 'worker', internalIP: '10.0.0.5', pods: '', version: '', cpuSize: '', memSize: '', cpuPct: '', memPct: '' },
    }])
  })

  it('adds nothing when no node is pending', () => {
    expect(pendingRows([], [{ name: 'a' }])).toEqual([])
  })
})
