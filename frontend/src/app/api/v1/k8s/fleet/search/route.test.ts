import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const { searchMock, tenantMock } = vi.hoisted(() => ({ searchMock: vi.fn(), tenantMock: vi.fn() }))
vi.mock('@/lib/k8s/fleet', () => ({ searchFleet: (...a: unknown[]) => searchMock(...a) }))
vi.mock('@/lib/k8s/fleetAccess', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/fleetAccess')>()),
  tenantClusters: (...a: unknown[]) => tenantMock(...a),
}))

import { GET } from './route'

beforeEach(() => {
  tenantMock.mockReset().mockResolvedValue({ ok: true, ids: ['c1', 'c2'], names: new Map([['c1', 'lab'], ['c2', 'prod']]) })
  searchMock.mockReset().mockResolvedValue({ ok: true, objects: [], more: false, incomplete: ['c2'] })
})

describe('GET /api/v1/k8s/fleet/search', () => {
  it('names the clusters whose index may miss objects', async () => {
    const res = await callRoute(GET as any, { searchParams: { q: 'web' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({ incomplete: ['prod'] })
  })
})
