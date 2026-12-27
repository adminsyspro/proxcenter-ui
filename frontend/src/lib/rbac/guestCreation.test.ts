import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ check: vi.fn(), perimeter: vi.fn() }))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { VM_CREATE: 'vm.create' },
  checkPermission: h.check,
  getRequestGuestScopePerimeter: h.perimeter,
}))

import { guestCreationAccess, guestCreationPool } from './guestCreation'

const REFUSAL = new Response(null, { status: 403 })
const perimeter = (over = {}) => ({ restricted: true, holdsPermission: true, hasVisibleGuests: true, pools: new Set(['a']), nodes: new Set<string>(), ...over })

beforeEach(() => {
  h.check.mockReset().mockResolvedValue(null)
  h.perimeter.mockReset().mockResolvedValue(null)
})

describe('guestCreationAccess', () => {
  it('passes with vm.create on the cluster, without reading the guests', async () => {
    expect(await guestCreationAccess('c1')).toEqual({ denied: null, perimeter: null })
    expect(h.check).toHaveBeenCalledWith('vm.create', 'connection', 'c1')
    expect(h.perimeter).not.toHaveBeenCalled()
  })

  it('passes for a caller scoped to guests of this cluster', async () => {
    h.check.mockResolvedValue(REFUSAL)
    h.perimeter.mockResolvedValue(perimeter())
    expect(await guestCreationAccess('c1')).toMatchObject({ denied: null, perimeter: { restricted: true } })
  })

  it.each([null, perimeter({ holdsPermission: false }), perimeter({ hasVisibleGuests: false })])('answers the refusal otherwise', async found => {
    h.check.mockResolvedValue(REFUSAL)
    h.perimeter.mockResolvedValue(found)
    expect(await guestCreationAccess('c1')).toEqual({ denied: REFUSAL })
  })
})

describe('guestCreationPool', () => {
  it('keeps the requested pool of a caller scoped to no pool', () => {
    expect(guestCreationPool(null, 'x')).toEqual({ refused: null, pool: 'x' })
    expect(guestCreationPool(perimeter({ restricted: false }), '')).toEqual({ refused: null, pool: '' })
  })

  it('holds a scoped caller to its pools, a single one being implicit', () => {
    expect(guestCreationPool(perimeter(), 'a')).toEqual({ refused: null, pool: 'a' })
    expect(guestCreationPool(perimeter(), '')).toEqual({ refused: null, pool: 'a' })
    expect(guestCreationPool(perimeter(), 'b').refused?.status).toBe(403)
    expect(guestCreationPool(perimeter({ pools: new Set(['a', 'b']) }), '').refused?.status).toBe(400)
    expect(guestCreationPool(perimeter({ pools: new Set() }), '').refused?.status).toBe(400)
  })
})
