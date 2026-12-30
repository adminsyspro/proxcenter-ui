import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireProvisionTarget = vi.fn()
vi.mock('@/lib/k8s/provisionAccess', () => ({ requireProvisionTarget: (...a: unknown[]) => requireProvisionTarget(...a) }))

import { rebuildDenied, rebuildNodes } from './rebuild'

beforeEach(() => {
  requireProvisionTarget.mockReset().mockResolvedValue(null)
})

describe('rebuildNodes', () => {
  it('lists the servers first, then the agents', () => {
    const layout = {
      controlPlane: [{ name: 'c-cp-1', vmid: 101 }, { name: 'c-cp-2', vmid: 102 }],
      workers: [{ name: 'c-worker-1', vmid: 111 }],
    }
    expect(rebuildNodes(layout as any)).toEqual([
      { name: 'c-cp-1', vmid: 101, role: 'server' },
      { name: 'c-cp-2', vmid: 102, role: 'server' },
      { name: 'c-worker-1', vmid: 111, role: 'agent' },
    ])
  })

  it('is empty without a layout, and reads a layout without workers', () => {
    expect(rebuildNodes(null)).toEqual([])
    expect(rebuildNodes(undefined)).toEqual([])
    expect(rebuildNodes({ controlPlane: [{ name: 'c-cp-1', vmid: 101 }] } as any)).toEqual([{ name: 'c-cp-1', vmid: 101, role: 'server' }])
  })
})

describe('rebuildDenied', () => {
  it('allows the caller who may both create and delete VMs on the connection', async () => {
    expect(await rebuildDenied('t1', 'conn-1')).toBeNull()
    expect(requireProvisionTarget).toHaveBeenCalledWith('t1', 'conn-1', 'create')
    expect(requireProvisionTarget).toHaveBeenCalledWith('t1', 'conn-1', 'delete')
  })

  it('refuses without the right to create, and asks nothing more', async () => {
    const denied = Response.json({ error: 'forbidden' }, { status: 403 })
    requireProvisionTarget.mockResolvedValueOnce(denied)
    expect(await rebuildDenied('t1', 'conn-1')).toBe(denied)
    expect(requireProvisionTarget).toHaveBeenCalledTimes(1)
  })

  it('refuses without the right to delete', async () => {
    const denied = Response.json({ error: 'forbidden' }, { status: 403 })
    requireProvisionTarget.mockResolvedValueOnce(null).mockResolvedValueOnce(denied)
    expect(await rebuildDenied('t1', 'conn-1')).toBe(denied)
  })

  it('answers 404 when the run names no connection', async () => {
    const r = await rebuildDenied('t1', undefined)
    expect(r?.status).toBe(404)
    expect(await r?.json()).toEqual({ error: 'connection_not_found' })
    expect(requireProvisionTarget).not.toHaveBeenCalled()
  })
})
