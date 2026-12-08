import { beforeEach, describe, expect, it, vi } from 'vitest'

const { findManyMock, createManyMock, clearScopeMock, noteGrowthMock } = vi.hoisted(() => ({
  noteGrowthMock: vi.fn(),
  findManyMock: vi.fn(),
  createManyMock: vi.fn(),
  clearScopeMock: vi.fn(),
}))

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    vdc: { findMany: (...a: unknown[]) => findManyMock(...a) },
    vdcNode: { createMany: (...a: unknown[]) => createManyMock(...a) },
  },
}))
vi.mock('./clusterGrowth', () => ({ noteClusterNodeSync: (...a: unknown[]) => noteGrowthMock(...a) }))
vi.mock('./scope', () => ({ clearVdcScopeCache: (...a: unknown[]) => clearScopeMock(...a) }))

import { mergeNodeLists } from './mergeNodeLists'
import { forgetVdcNodeSync, syncVdcNodesWithCluster, VDC_NODE_SYNC_RECHECK_MS } from './nodeSync'

const CONN = 'conn-ml5'

function vdc(id: string, tenantId: string, nodes: string[]) {
  return { id, tenantId, nodes: nodes.map(nodeName => ({ nodeName })) }
}

beforeEach(() => {
  findManyMock.mockReset()
  createManyMock.mockReset().mockResolvedValue({ count: 0 })
  clearScopeMock.mockReset()
  noteGrowthMock.mockReset()
  forgetVdcNodeSync()
})

describe('syncVdcNodesWithCluster: what Proxmox holds for the vDCs', () => {
  it('reports each pass of a cluster that has vDCs, with the number of nodes added', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-vog', 't-vog', ['n1'])])

    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])
    await vi.waitFor(() => expect(noteGrowthMock).toHaveBeenCalledWith(CONN, 1))

    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(noteGrowthMock).toHaveBeenCalledTimes(1)
  })

  it('costs nothing on a cluster without a vDC', async () => {
    findManyMock.mockResolvedValue([])

    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(noteGrowthMock).not.toHaveBeenCalled()
  })
})

describe('syncVdcNodesWithCluster', () => {
  it('adds a node that joined the cluster after the vDC was created', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-vog', 't-vog', ['n1', 'n2'])])

    const added = await syncVdcNodesWithCluster(CONN, ['n1', 'n2', 'n3', 'n4'])

    expect(added).toBe(2)
    expect(findManyMock.mock.calls[0][0].where).toEqual({ connectionId: CONN })
    expect(createManyMock).toHaveBeenCalledTimes(1)
    const { data, skipDuplicates } = createManyMock.mock.calls[0][0]
    expect(skipDuplicates).toBe(true)
    expect(data.map((r: any) => [r.vdcId, r.nodeName])).toEqual([['vdc-vog', 'n3'], ['vdc-vog', 'n4']])
    expect(clearScopeMock).toHaveBeenCalledWith('t-vog')
  })

  it('completes every vDC of the connection, each with its own missing nodes', async () => {
    findManyMock.mockResolvedValue([
      vdc('vdc-a', 't-a', ['n1', 'n2', 'n3']),
      vdc('vdc-b', 't-b', ['n1']),
    ])

    const added = await syncVdcNodesWithCluster(CONN, ['n1', 'n2', 'n3'])

    expect(added).toBe(2)
    expect(createManyMock).toHaveBeenCalledTimes(1)
    expect(createManyMock.mock.calls[0][0].data.map((r: any) => `${r.vdcId}:${r.nodeName}`)).toEqual(['vdc-b:n2', 'vdc-b:n3'])
    expect(clearScopeMock).toHaveBeenCalledTimes(1)
    expect(clearScopeMock).toHaveBeenCalledWith('t-b')
  })

  it('never removes a node, even one the cluster no longer lists', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', ['n1', 'n2', 'gone'])])

    const added = await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])

    expect(added).toBe(0)
    expect(createManyMock).not.toHaveBeenCalled()
    expect(clearScopeMock).not.toHaveBeenCalled()
  })

  it('does nothing when the cluster could not be read (empty node list)', async () => {
    const added = await syncVdcNodesWithCluster(CONN, [])

    expect(added).toBe(0)
    expect(findManyMock).not.toHaveBeenCalled()
  })

  it('ignores blank and duplicate node names', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', [])])

    await syncVdcNodesWithCluster(CONN, ['n2', '', 'n1', 'n2', undefined as unknown as string])

    expect(createManyMock.mock.calls[0][0].data.map((r: any) => r.nodeName)).toEqual(['n1', 'n2'])
  })

  it('reads the database once while the node set is unchanged, again after the recheck delay', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', ['n1', 'n2'])])
    let now = 1_000_000

    await syncVdcNodesWithCluster(CONN, ['n2', 'n1'], () => now)
    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'], () => now)
    expect(findManyMock).toHaveBeenCalledTimes(1)

    now += VDC_NODE_SYNC_RECHECK_MS + 1
    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'], () => now)
    expect(findManyMock).toHaveBeenCalledTimes(2)
  })

  it('reads the database at once when the cluster gains a node', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', ['n1', 'n2'])])

    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])
    await syncVdcNodesWithCluster(CONN, ['n1', 'n2', 'n3'])

    expect(findManyMock).toHaveBeenCalledTimes(2)
    expect(createManyMock.mock.calls[0][0].data.map((r: any) => r.nodeName)).toEqual(['n3'])
  })

  it('reads the database again once a vDC of the connection was written', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', ['n1', 'n2'])])

    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])
    forgetVdcNodeSync(CONN)
    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])

    expect(findManyMock).toHaveBeenCalledTimes(2)
  })

  it('retries on the next call when the database write fails', async () => {
    findManyMock.mockResolvedValue([vdc('vdc-a', 't-a', ['n1'])])
    createManyMock.mockRejectedValueOnce(new Error('db down'))

    await expect(syncVdcNodesWithCluster(CONN, ['n1', 'n2'])).rejects.toThrow('db down')
    await syncVdcNodesWithCluster(CONN, ['n1', 'n2'])

    expect(findManyMock).toHaveBeenCalledTimes(2)
    expect(createManyMock).toHaveBeenCalledTimes(2)
  })
})

describe('mergeNodeLists', () => {
  it('keeps the stored nodes and adds the live ones, without duplicates', () => {
    expect(mergeNodeLists(['n1', 'offline-n4'], ['n1', 'n2', 'n3'])).toEqual(['n1', 'offline-n4', 'n2', 'n3'])
  })

  it('drops blank names', () => {
    expect(mergeNodeLists(['', 'n1'], [undefined as unknown as string, 'n1'])).toEqual(['n1'])
  })
})
