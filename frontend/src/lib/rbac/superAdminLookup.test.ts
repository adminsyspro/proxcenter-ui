import { beforeEach, describe, expect, it, vi } from 'vitest'

const { findFirstMock } = vi.hoisted(() => ({
  findFirstMock: vi.fn<(args: { where: Record<string, unknown> }) => Promise<{ id: string } | null>>(),
}))

vi.mock('@/lib/db/prisma', () => ({ prisma: { rbacUserRole: { findFirst: findFirstMock } } }))

import { isUserSuperAdmin } from './index'

beforeEach(() => {
  findFirstMock.mockReset().mockResolvedValue({ id: 'assignment-of-someone' })
})

describe('isUserSuperAdmin', () => {
  it('finds the assignment of the user it is asked about', async () => {
    expect(await isUserSuperAdmin('u1')).toBe(true)
    expect(findFirstMock.mock.calls[0][0].where).toMatchObject({ userId: 'u1', roleId: 'role_super_admin' })
  })

  it('answers no without a user id, where the lookup would match any super admin', async () => {
    const missing: { userId?: string } = {}

    expect(await isUserSuperAdmin(missing.userId as string)).toBe(false)
    expect(await isUserSuperAdmin('')).toBe(false)
    expect(findFirstMock).not.toHaveBeenCalled()
  })
})
