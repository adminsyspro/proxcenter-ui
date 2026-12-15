import { describe, it, expect, vi, beforeEach } from 'vitest'

const findUnique = vi.fn()
const updateMany = vi.fn()
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesCluster: { findUnique: (...a: unknown[]) => findUnique(...a), updateMany: (...a: unknown[]) => updateMany(...a) } } }))

import { allowedExposures, DEFAULT_MEMBER_EXPOSURE, getMemberExposure, parseMemberExposure, setMemberExposure } from './exposure'

beforeEach(() => { findUnique.mockReset(); updateMany.mockReset() })

describe('member exposure of a cluster', () => {
  it('by default a member may ask for a LoadBalancer, not for a NodePort', () => {
    expect(DEFAULT_MEMBER_EXPOSURE).toEqual({ nodePort: false, loadBalancer: true })
    expect(allowedExposures(DEFAULT_MEMBER_EXPOSURE)).toEqual(new Set(['LoadBalancer']))
    expect(allowedExposures({ nodePort: true, loadBalancer: true })).toEqual(new Set(['NodePort', 'LoadBalancer']))
    expect(allowedExposures({ nodePort: false, loadBalancer: false })).toEqual(new Set())
  })

  it('reads the setting of a cluster of the tenant, the defaults otherwise', async () => {
    findUnique.mockResolvedValue({ tenantId: 't1', memberNodePort: true, memberLoadBalancer: false })
    expect(await getMemberExposure('t1', 'c1')).toEqual({ nodePort: true, loadBalancer: false })
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'c1' }, select: { tenantId: true, memberNodePort: true, memberLoadBalancer: true } })
    // Another tenant's cluster, or none: never its setting.
    expect(await getMemberExposure('t2', 'c1')).toEqual(DEFAULT_MEMBER_EXPOSURE)
    findUnique.mockResolvedValue(null)
    expect(await getMemberExposure('t1', 'gone')).toEqual(DEFAULT_MEMBER_EXPOSURE)
  })

  it('saves it on a cluster of the tenant only', async () => {
    updateMany.mockResolvedValue({ count: 1 })
    expect(await setMemberExposure('t1', 'c1', { nodePort: true, loadBalancer: false })).toBe(true)
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'c1', tenantId: 't1' }, data: { memberNodePort: true, memberLoadBalancer: false } })
    updateMany.mockResolvedValue({ count: 0 })
    expect(await setMemberExposure('t2', 'c1', { nodePort: true, loadBalancer: true })).toBe(false)
  })

  it('takes a body with both switches as booleans, nothing else', () => {
    expect(parseMemberExposure({ nodePort: true, loadBalancer: false, extra: 1 })).toEqual({ nodePort: true, loadBalancer: false })
    for (const body of [null, undefined, 'x', {}, { nodePort: true }, { nodePort: 'true', loadBalancer: false }, { nodePort: 1, loadBalancer: 0 }]) {
      expect(parseMemberExposure(body)).toBeNull()
    }
  })
})
