import { expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ scope: vi.fn() }))
vi.mock('@/lib/rbac', () => ({ getCurrentRbacInfraScope: h.scope }))

import { connectionReach } from './connectionReach'

it('reaches everything when nothing narrows the permission, an object bound to no cluster included', async () => {
  h.scope.mockResolvedValue(null)
  const reach = await connectionReach('reports.view')

  expect(h.scope).toHaveBeenCalledWith('reports.view')
  expect([reach.all, reach.has('c1'), reach.has(undefined)]).toEqual([true, true, true])
})

it('reaches the clusters granted whole, never one known through a node or a guest', async () => {
  h.scope.mockResolvedValue({
    fullConnections: new Set(['c1']),
    nodesByConnection: new Map([['c2', new Set(['n1'])]]),
    nodeGrantsByConnection: new Map([['c2', new Set(['n1'])]]),
    guestDerived: true,
  })
  const reach = await connectionReach('reports.view')

  expect(reach.all).toBe(false)
  expect(['c1', 'c2', '', undefined, null, 1].map(reach.has)).toEqual([true, false, false, false, false, false])
})
