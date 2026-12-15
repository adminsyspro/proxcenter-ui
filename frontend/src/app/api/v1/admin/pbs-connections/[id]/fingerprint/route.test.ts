import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

// POST /api/v1/admin/pbs-connections/[id]/fingerprint: a certificate the
// operator confirmed (roadmap#226) is never replaced by an unverified read.

const { findUniqueMock, updateMock, captureMock, sessionMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(),
  captureMock: vi.fn(),
  sessionMock: vi.fn(),
}))

vi.mock('next-auth', () => ({ getServerSession: () => sessionMock() }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('@/lib/rbac', () => ({ isUserSuperAdmin: async () => true }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: findUniqueMock, update: updateMock } } }))
vi.mock('@/lib/proxmox/pbsFingerprint', () => ({ captureFingerprint: captureMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))

import { POST } from './route'

const post = () => callRoute(POST, { method: 'POST', params: { id: 'p1' } })

beforeEach(() => {
  findUniqueMock.mockReset()
  updateMock.mockReset().mockResolvedValue({})
  captureMock.mockReset()
  sessionMock.mockReset().mockResolvedValue({ user: { id: 'u1' } })
})

describe('PBS fingerprint capture', () => {
  it('stores what it reads on a PBS without a confirmed certificate (unchanged)', async () => {
    findUniqueMock.mockResolvedValue({ baseUrl: 'https://pbs:8007', type: 'pbs', tlsTrustKind: null, tlsTrustFingerprint: null })
    captureMock.mockResolvedValue('AA:BB')
    const res = await post()
    expect(res.status).toBe(200)
    expect(updateMock).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { fingerprint: 'AA:BB' } })
  })

  it('keeps the confirmed certificate when it still matches', async () => {
    findUniqueMock.mockResolvedValue({ baseUrl: 'https://pbs:8007', type: 'pbs', tlsTrustKind: 'certificate', tlsTrustFingerprint: 'AA:BB' })
    captureMock.mockResolvedValue('AA:BB')
    const res = await post()
    expect(res.status).toBe(200)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('refuses a different certificate: it goes through Verify certificate', async () => {
    findUniqueMock.mockResolvedValue({ baseUrl: 'https://pbs:8007', type: 'pbs', tlsTrustKind: 'certificate', tlsTrustFingerprint: 'AA:BB' })
    captureMock.mockResolvedValue('CC:DD')
    const res = await post()
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/certificate changed/)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('is refused to a non super admin and for a non PBS connection', async () => {
    sessionMock.mockResolvedValue(null)
    expect((await post()).status).toBe(403)
    sessionMock.mockResolvedValue({ user: { id: 'u1' } })
    findUniqueMock.mockResolvedValue({ baseUrl: 'https://x', type: 'pve' })
    expect((await post()).status).toBe(404)
  })
})
