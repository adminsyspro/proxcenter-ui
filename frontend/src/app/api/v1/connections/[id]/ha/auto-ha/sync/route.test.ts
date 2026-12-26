import { beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetchMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: unknown) => handler }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_opts: unknown, handler: unknown) => handler }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/db/settings', () => ({ getSetting: async () => ({ enabled: true, state: 'started' }) }))
vi.mock('@/lib/tenant/iaasGuard', () => ({ denyIaasTenant: async () => null }))
vi.mock('@/lib/rbac', async io => ({ ...(await io<typeof import('@/lib/rbac')>()), checkPermission: async () => null }))

import { callRoute } from '@/__tests__/setup/route-test'
import { holdGuestNics, resetNicHolds } from '@/lib/vdc/nicHold'

import { POST } from './route'

beforeEach(() => {
  resetNicHolds()
  pveFetchMock.mockReset().mockImplementation(async (_conn: unknown, path: string, opts?: { method?: string }) => {
    if (opts?.method === 'POST') return null
    if (path === '/cluster/resources') return [{ type: 'qemu', vmid: 101 }, { type: 'qemu', vmid: 102 }, { type: 'qemu', vmid: 103 }]
    return [{ sid: 'vm:103' }]
  })
})

describe('POST auto-ha/sync', () => {
  it('leaves out a guest whose NICs are not limited to its vDC yet: HA would start it', async () => {
    holdGuestNics('c1', 101)
    const res = await callRoute(POST as never, { params: { id: 'c1' }, method: 'POST' })
    const { data } = await res.json()
    expect(data).toEqual({ added: 1, skipped: 1, errors: [expect.stringMatching(/^vm:101: .*not limited/)] })
    const posted = pveFetchMock.mock.calls.filter(c => c[2]?.method === 'POST')
    expect(posted.map(c => new URLSearchParams(c[2].body).get('sid'))).toEqual(['vm:102'])
  })
})
