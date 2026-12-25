/**
 * roadmap#285: administering the VDI takes vdi.manage over the whole tenant.
 * The guard is the real one, on real grants: users, roles of the catalogue,
 * assignments and memberships are rows. Every route is asked, so that a new one
 * without the guard is seen here.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { ALL_PERMISSIONS, ROLES } from '../../../../../../prisma/roleCatalogue'
import { access, grant, NOW, noRights, pool, principal, resetVdi } from './vdiFixtures'

/** The tables asked beyond who the caller is. */
const read = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/db/prisma', () => ({
  prisma: new Proxy(prismaTest, {
    get(target, model: string) {
      if (/^(vdi|vdc|connection)/.test(model)) read.add(model)
      return (target as any)[model]
    },
  }),
}))
vi.mock('@/lib/audit', () => ({ audit: async () => 'a' }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/auth/principal', async io => ({ ...(await io<typeof import('@/lib/auth/principal')>()), getPrincipal: () => principal() }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async () => true }))

const { requireVdiManage } = await import('@/lib/vdi/guard')
const pools = await import('../pools/route')

const ROOT = path.resolve(__dirname, '..')
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const routes = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter(f => path.basename(f) === 'route.ts').sort()

const CUSTOM = ['t-vdi-narrow', 't-vdi-mixed', 't-vdi-wide']
const NARROW = { status: 403, error: 'whole_tenant_required' }

async function seedRole(id: string, permissions: string[], over: Record<string, unknown> = {}) {
  const data = { name: id, isSystem: true, createdAt: NOW, updatedAt: NOW, ...over }
  await prismaTest.rbacRole.upsert({ where: { id }, update: data as any, create: { id, ...data } as any })
  await prismaTest.rbacRolePermission.deleteMany({ where: { roleId: id } })
  const held = await prismaTest.rbacPermission.findMany({ where: permissions.includes('*') ? {} : { name: { in: permissions } }, select: { id: true } })
  await prismaTest.rbacRolePermission.createMany({ data: held.map(p => ({ roleId: id, permissionId: p.id })) })
}

/** Signs a new user in to `tenantId`, a member of it. */
async function signIn(id: string, tenantId: string) {
  access.user = { id, tenantId }
  await prismaTest.user.create({ data: { id, email: `${id}@x.test`, createdAt: NOW, updatedAt: NOW } })
  await prismaTest.userTenant.create({ data: { userId: id, tenantId, joinedAt: NOW } })
}

const assign = (roleId: string, scopeType: string, scopeTarget: string | null = null, tenantId = access.user.tenantId) =>
  prismaTest.rbacUserRole.create({ data: { id: `${access.user.id}:${roleId}:${scopeType}:${scopeTarget}`, userId: access.user.id, roleId, tenantId, scopeType, scopeTarget, grantedAt: NOW } })

const asked = async () => {
  const { denied, user } = await requireVdiManage()
  return denied ? { status: denied.status, error: (await denied.json()).error } : user
}

const cleanUp = async () => {
  await prismaTest.user.deleteMany({ where: { id: { startsWith: 't-vdi-' } } })
  await prismaTest.rbacRole.deleteMany({ where: { id: { in: CUSTOM } } })
}

beforeAll(async () => {
  await prismaTest.rbacPermission.createMany({ data: ALL_PERMISSIONS.map(p => ({ id: p.id, name: p.id, category: p.category })), skipDuplicates: true })
  for (const r of ROLES.filter(r => ['role_super_admin', 'role_provider_admin', 'role_tenant_admin'].includes(r.id))) await seedRole(r.id, r.permissions)
})
beforeEach(async () => {
  await resetVdi()
  await cleanUp()
  await pool({ id: 'p-default' })
  await pool({ id: 'p-msp', name: 'msp', tenantId: 'msp', vdcId: 'vdc-msp' })
  read.clear()
})
afterAll(cleanUp)

describe('who administers the VDI', () => {
  it.each([
    ['a tenant admin, whose role is followed as it is', 'role_tenant_admin', 'inherit', 'msp', 'p-msp'],
    ['a tenant admin of the provider tenant', 'role_tenant_admin', 'inherit', 'default', 'p-default'],
    ['a tenant admin with an explicit global scope', 'role_tenant_admin', 'global', 'msp', 'p-msp'],
    ['a provider admin', 'role_provider_admin', 'inherit', 'default', 'p-default'],
    ['a super admin', 'role_super_admin', 'global', 'default', 'p-default'],
  ])('%s', async (_who, roleId, scope, tenantId, poolId) => {
    await signIn('t-vdi-admin', tenantId)
    await assign(roleId, scope)
    expect(await asked()).toEqual({ id: 't-vdi-admin', tenantId })
    const res = await callRoute(pools.GET as any)
    expect(res.status).toBe(200)
    expect((await res.json()).data.map((p: any) => p.id)).toEqual([poolId])
  })

  it('a super admin of the provider, in any tenant', async () => {
    await signIn('t-vdi-admin', 'msp')
    await assign('role_super_admin', 'global', null, 'default')
    expect(await asked()).toEqual({ id: 't-vdi-admin', tenantId: 'msp' })
  })

  it('a direct grant over the whole tenant, or a role whose default scopes include it all', async () => {
    await signIn('t-vdi-direct', 'msp')
    await grant(['vdi.manage'])
    expect(await asked()).toEqual({ id: 't-vdi-direct', tenantId: 'msp' })
    await seedRole('t-vdi-wide', ['vdi.manage'], { isSystem: false, tenantId: 'msp', defaultScopes: [{ scopeType: 'vm', scopeTarget: 'c1:pve1:qemu:100' }, { scopeType: 'global', scopeTarget: null }] })
    await signIn('t-vdi-custom', 'msp')
    await assign('t-vdi-wide', 'inherit')
    expect(await asked()).toEqual({ id: 't-vdi-custom', tenantId: 'msp' })
  })
})

describe('who does not', () => {
  beforeEach(() => signIn('t-vdi-user', 'msp'))

  it.each([['vm', 'c1:pve1:qemu:100'], ['node', 'c1:pve1'], ['connection', 'c1'], ['tag', 'vdi'], ['pool', 'vdc-msp-pool']])('a tenant admin of a %s only', async (scope, target) => {
    await assign('role_tenant_admin', scope, target)
    expect(await asked()).toEqual(NARROW)
  })

  it('a direct grant on one VM', async () => {
    await grant(['vdi.manage'], 'vm', 'c1:pve1:qemu:100')
    expect(await asked()).toEqual(NARROW)
  })

  it('an assignment that follows a role with narrower default scopes', async () => {
    await seedRole('t-vdi-narrow', ['vdi.manage'], { isSystem: false, tenantId: 'msp', defaultScopes: [{ scopeType: 'pool', scopeTarget: 'vdc-msp-pool' }] })
    await assign('t-vdi-narrow', 'inherit')
    expect(await asked()).toEqual(NARROW)
  })

  it('another right over the whole tenant does not widen vdi.manage on one VM', async () => {
    await seedRole('t-vdi-mixed', ['vm.view', 'vm.clone'], { isSystem: false, tenantId: 'msp' })
    await assign('t-vdi-mixed', 'inherit')
    await grant(['vdi.manage'], 'vm', 'c1:pve1:qemu:100')
    expect(await asked()).toEqual(NARROW)
  })

  it('a whole-tenant grant in another tenant', async () => {
    await assign('role_tenant_admin', 'inherit', null, 'default')
    expect((await asked() as any).status).toBe(403)
    await grant(['vdi.manage'], 'vm', 'c1:pve1:qemu:100')
    expect(await asked()).toEqual(NARROW)
  })

  it('without the right at all, the refusal stays the one of every route', async () => {
    expect(await asked()).toEqual({ status: 403, error: 'Permission denied: vdi.manage' })
  })
})

describe('every VDI admin route', () => {
  it('is known here', () => {
    expect(routes.length).toBeGreaterThanOrEqual(20)
  })

  it.each(routes)('%s refuses a narrow grant before it reads anything', async file => {
    const handlers = await import(path.join(ROOT, file))
    const methods = METHODS.filter(m => handlers[m])
    expect(methods).not.toEqual([])
    for (const tenantId of ['msp', 'default']) {
      await signIn(`t-vdi-${tenantId}`, tenantId)
      await assign('role_tenant_admin', 'vm', 'c1:pve1:qemu:100')
      for (const method of methods) {
        read.clear()
        const res = await callRoute(handlers[method], {
          method, params: { poolId: 'p-msp', desktopId: 'd', buildId: 'b', portalId: 'p', realmId: 'r-msp', sessionId: 's', vdiUserId: 'mspuser' }, ...(method !== 'GET' && { body: {} }),
        })
        expect([method, res.status, await res.json()]).toEqual([method, 403, { error: NARROW.error }])
        expect([...read]).toEqual([])
      }
    }
  })
})
