/**
 * ui#1540: a service-desk account created in the provider view stayed a member
 * of the provider tenant, with no grant there, and landed on it after login.
 * The sync now drops that membership; this migration does it once for the
 * accounts that already exist. Replayed here on seeded rows; the SQL is
 * idempotent, so running it a second time changes nothing.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

const SQL = readFileSync(
  path.resolve(__dirname, '../../../prisma/migrations/20261211120000_service_desk_leave_provider_tenant/migration.sql'),
  'utf8',
)

async function runMigration() {
  const statements = SQL.split(/;\s*\n/).map(s => s.trim()).filter(Boolean)
  await prismaTest.$transaction(async tx => {
    await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${testSchema}"`)
    for (const s of statements) await tx.$executeRawUnsafe(s)
  })
}

const now = new Date()
const earlier = new Date(now.getTime() - 3_600_000)
const later = new Date(now.getTime() + 3_600_000)
const past = new Date(now.getTime() - 86_400_000)

const TENANTS = ['default', 'm1540-t1', 'm1540-t2']
const ROLES = [
  { id: 'm1540_sd', audience: 'service_desk' },
  { id: 'm1540_tenant', audience: 'tenant' },
  { id: 'm1540_provider', audience: null },
]

async function account(id: string, memberships: string[]) {
  await prismaTest.user.create({ data: { id, email: `${id}@example.com`, createdAt: now, updatedAt: now } })
  for (const [i, tenantId] of memberships.entries()) {
    await prismaTest.userTenant.create({
      data: { userId: id, tenantId, isDefault: tenantId === 'default', joinedAt: tenantId === 'default' ? earlier : i === 1 ? now : later },
    })
  }
}

async function grant(userId: string, roleId: string, tenantId: string, expiresAt: Date | null = null) {
  await prismaTest.rbacUserRole.create({
    data: { id: `${userId}-${roleId}-${tenantId}`, userId, roleId, scopeType: 'inherit', tenantId, grantedAt: now, expiresAt },
  })
}

async function memberships(userId: string) {
  const rows = await prismaTest.userTenant.findMany({ where: { userId }, orderBy: { tenantId: 'asc' } })
  return rows.map(r => `${r.tenantId}${r.isDefault ? '*' : ''}`)
}

beforeEach(async () => {
  await truncate(['rbac_user_permissions', 'rbac_user_roles', 'user_tenants', 'users'])
  for (const id of TENANTS) {
    await prismaTest.tenant.upsert({ where: { id }, update: {}, create: { id, slug: id, name: id, operatingModel: id === 'default' ? null : 'msp', createdAt: now, updatedAt: now } })
  }
  for (const r of ROLES) {
    await prismaTest.rbacRole.upsert({
      where: { id: r.id },
      update: { audience: r.audience },
      create: { id: r.id, name: r.id, audience: r.audience, createdAt: now, updatedAt: now },
    })
  }
  await prismaTest.rbacRole.upsert({
    where: { id: 'role_super_admin' },
    update: {},
    create: { id: 'role_super_admin', name: 'Super Admin m1540', isSystem: true, createdAt: now, updatedAt: now },
  })
  await prismaTest.rbacPermission.upsert({ where: { id: 'm1540.view' }, update: {}, create: { id: 'm1540.view', name: 'm1540.view', category: 'vm' } })
})

describe('20261211120000_service_desk_leave_provider_tenant', () => {
  it('drops the grant-less provider membership of a service-desk account; its first customer tenant becomes the landing one', async () => {
    await account('sd', ['default', 'm1540-t1', 'm1540-t2'])
    await grant('sd', 'm1540_sd', 'm1540-t1')
    await grant('sd', 'm1540_sd', 'm1540-t2')

    await runMigration()

    expect(await memberships('sd')).toEqual(['m1540-t1*', 'm1540-t2'])
  })

  it('keeps the provider membership while a role, a permission or super admin stands there', async () => {
    for (const id of ['withRole', 'withPerm', 'superAdmin']) {
      await account(id, ['default', 'm1540-t1'])
      await grant(id, 'm1540_sd', 'm1540-t1')
    }
    await grant('withRole', 'm1540_provider', 'default')
    await prismaTest.rbacUserPermission.create({
      data: { id: 'withPerm-p', userId: 'withPerm', permissionId: 'm1540.view', scopeType: 'global', tenantId: 'default', grantedAt: now },
    })
    await grant('superAdmin', 'role_super_admin', 'm1540-t1')

    await runMigration()

    for (const id of ['withRole', 'withPerm', 'superAdmin']) expect(await memberships(id)).toEqual(['default*', 'm1540-t1'])
  })

  it('leaves alone an expired service-desk grant, an ordinary tenant role, and a user with no other membership', async () => {
    await account('expired', ['default', 'm1540-t1'])
    await grant('expired', 'm1540_sd', 'm1540-t1', past)
    await account('tenantUser', ['default', 'm1540-t1'])
    await grant('tenantUser', 'm1540_tenant', 'm1540-t1')
    await account('lonely', ['default'])
    await grant('lonely', 'm1540_sd', 'm1540-t1')

    await runMigration()

    expect(await memberships('expired')).toEqual(['default*', 'm1540-t1'])
    expect(await memberships('tenantUser')).toEqual(['default*', 'm1540-t1'])
    expect(await memberships('lonely')).toEqual(['default*'])
  })

  it('is idempotent', async () => {
    await account('sd', ['default', 'm1540-t1', 'm1540-t2'])
    await grant('sd', 'm1540_sd', 'm1540-t1')

    await runMigration()
    await runMigration()

    expect(await memberships('sd')).toEqual(['m1540-t1*', 'm1540-t2'])
  })
})
