import { describe, it, expect, vi, beforeEach } from 'vitest'

const buildKubeClientMock = vi.fn()
vi.mock('./client', () => ({ buildKubeClient: (...a: unknown[]) => buildKubeClientMock(...a) }))

import { countOf, getClusterCounts, clearClusterCounts } from './counts'

const input = (clusterId = 'c1', credentialVersion = 1) => ({
  clusterId, credentialVersion, server: 'https://10.0.0.1:6443', cred: { type: 'token' as const, value: 't' },
})

function client(nodes: unknown, pods: unknown) {
  const core = {
    listNode: vi.fn(async (_: unknown) => { if (nodes instanceof Error) throw nodes; return nodes }),
    listPodForAllNamespaces: vi.fn(async (_: unknown) => { if (pods instanceof Error) throw pods; return pods }),
  }
  buildKubeClientMock.mockReturnValue({ ok: true, makeApiClient: () => core })
  return core
}

beforeEach(() => {
  buildKubeClientMock.mockReset()
  clearClusterCounts()
})

describe('countOf', () => {
  it('adds what remains to the one item read', () => {
    expect(countOf({ items: [{}], metadata: { _continue: 'x', remainingItemCount: 86 } })).toBe(87)
  })
  it('counts the items when the list fits in the page', () => {
    expect(countOf({ items: [{}] })).toBe(1)
    expect(countOf({ items: [] })).toBe(0)
  })
  it('does not guess when the server leaves the rest unsaid', () => {
    expect(countOf({ items: [{}], metadata: { _continue: 'x' } })).toBeNull()
  })
})

describe('getClusterCounts', () => {
  it('reads one node and one pod, and counts the rest from what remains', async () => {
    const core = client(
      { items: [{}], metadata: { _continue: 'n', remainingItemCount: 1 } },
      { items: [{}], metadata: { _continue: 'p', remainingItemCount: 21 } },
    )
    expect(await getClusterCounts(input())).toEqual({ nodes: 2, pods: 22 })
    expect(core.listNode).toHaveBeenCalledWith({ limit: 1 })
    expect(core.listPodForAllNamespaces).toHaveBeenCalledWith({ limit: 1 })
  })

  it('keeps a count a minute, so a refresh storm reads the cluster once', async () => {
    const core = client({ items: [] }, { items: [] })
    await getClusterCounts(input(), 1_000)
    await getClusterCounts(input(), 50_000)
    expect(core.listNode).toHaveBeenCalledTimes(1)
    await getClusterCounts(input(), 62_000)
    expect(core.listNode).toHaveBeenCalledTimes(2)
  })

  it('reads again after the credential changed', async () => {
    const core = client({ items: [] }, { items: [] })
    await getClusterCounts(input('c1', 1), 1_000)
    await getClusterCounts(input('c1', 2), 2_000)
    expect(core.listNode).toHaveBeenCalledTimes(2)
  })

  it('leaves a figure out when its list is refused, keeps the other', async () => {
    client({ items: [{}, {}] }, new Error('403'))
    expect(await getClusterCounts(input())).toEqual({ nodes: 2, pods: null })
  })

  it('knows nothing when no client can be built', async () => {
    buildKubeClientMock.mockReturnValue({ ok: false })
    expect(await getClusterCounts(input())).toEqual({ nodes: null, pods: null })
  })
})
