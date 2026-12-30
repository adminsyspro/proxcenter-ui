/**
 * Switching the active tenant: real route and real rows, the session and the
 * caches apart. The switch must never give an account a membership it no longer
 * has, whatever is written between its check and its write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ session: vi.fn<() => Promise<any>>(), meanwhile: vi.fn<() => Promise<void>>() }))

vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next-auth', () => ({ getServerSession: m.session }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
// What another request writes once the access of this one was checked.
vi.mock('@/lib/tenant', async io => {
  const actual = await io<typeof import('@/lib/tenant')>()
  return {
    ...actual,
    userHasAccessToTenant: async (userId: string, tenantId: string) => {
      const ok = await actual.userHasAccessToTenant(userId, tenantId)
      await m.meanwhile()
      return ok
    },
  }
})

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { seedDefaultTenant } from '@/__tests__/setup/apiTokens'
import { callRoute } from '@/__tests__/setup/route-test'
import { removeUserFromTenant } from '@/lib/tenant'

import { POST } from './route'

const now = new Date()

const switchTo = async (tenantId: string) => (await callRoute(POST as any, { body: { tenantId } })).status
const memberships = async () =>
  (await prismaTest.userTenant.findMany({ where: { userId: 'u1' }, orderBy: { tenantId: 'asc' } })).map(r => `${r.tenantId}${r.isDefault ? '*' : ''}`)
const superAdmin = () => prismaTest.rbacUserRole.create({
  data: { id: 'g1', userId: 'u1', roleId: 'role_super_admin', scopeType: 'global', tenantId: 'acme', grantedAt: now },
})

beforeEach(async () => {
  m.meanwhile.mockReset().mockResolvedValue(undefined)
  m.session.mockReset().mockResolvedValue({ user: { id: 'u1', email: 'u1@example.com', tenantId: 'acme' } })
  await truncate(['audit_logs', 'rbac_user_roles', 'rbac_role_permissions', 'user_tenants', 'sessions', 'users', 'tenants'])
  await prismaTest.rbacRole.deleteMany({})
  await prismaTest.rbacRole.create({ data: { id: 'role_super_admin', name: 'Super', isSystem: true, createdAt: now, updatedAt: now } })
  await seedDefaultTenant()
  for (const id of ['acme', 'beta', 'gamma']) {
    await prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel: 'iaas', createdAt: now, updatedAt: now } })
  }
  await prismaTest.user.create({ data: { id: 'u1', email: 'u1@example.com', tenantId: 'acme', password: 'hash', createdAt: now, updatedAt: now, authProvider: 'credentials' } })
  await prismaTest.userTenant.createMany({
    data: [{ userId: 'u1', tenantId: 'acme', isDefault: true, joinedAt: now }, { userId: 'u1', tenantId: 'beta', isDefault: false, joinedAt: now }],
  })
})

describe('POST /api/v1/auth/switch-tenant', () => {
  it('makes a tenant of the user the only default one', async () => {
    expect(await switchTo('beta')).toBe(200)
    expect(await memberships()).toEqual(['acme', 'beta*'])
  })

  it('refuses a tenant the user is not a member of, and one that is disabled', async () => {
    expect(await switchTo('gamma')).toBe(403)
    await prismaTest.tenant.update({ where: { id: 'beta' }, data: { enabled: false } })
    expect(await switchTo('beta')).toBe(404)
    expect(await memberships()).toEqual(['acme*', 'beta'])
  })

  it('creates the membership a super admin does not have yet', async () => {
    await superAdmin()
    expect(await switchTo('gamma')).toBe(200)
    expect(await memberships()).toEqual(['acme', 'beta', 'gamma*'])
  })

  it('does not give back a membership removed meanwhile', async () => {
    m.meanwhile.mockImplementationOnce(() => removeUserFromTenant('u1', 'beta'))
    expect(await switchTo('beta')).toBe(403)
    expect(await memberships()).toEqual(['acme*'])
  })

  it('creates nothing for an account that is no longer a super admin', async () => {
    await superAdmin()
    m.meanwhile.mockImplementationOnce(async () => { await prismaTest.rbacUserRole.deleteMany({ where: { userId: 'u1' } }) })
    expect(await switchTo('gamma')).toBe(403)
    expect(await memberships()).toEqual(['acme*', 'beta'])
  })
})
