/**
 * Placing an account: membership of the provider tenant, service desk role,
 * and roles given on the way, through every route that can do it. Real routes,
 * real RBAC and real rows; only the session, the headers and the license are
 * stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { headersMock, sessionMock } = vi.hoisted(() => ({
  headersMock: vi.fn<() => Promise<Headers>>(),
  sessionMock: vi.fn<() => Promise<any>>(),
}))

vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('next-auth', () => ({ getServerSession: sessionMock }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { ENTERPRISE_WITH_API_ACCESS, seedApiToken, seedDefaultTenant, tokenHeaders } from '@/__tests__/setup/apiTokens'
import { _impl } from '@/lib/auth/requireEnterprise'
import { _resetLicenseVerdictCache } from '@/lib/api-tokens/licenseGate'
import { _resetRateLimitCounters } from '@/lib/api-tokens/rateLimit'
import { _resetCreatorCheckCache } from '@/lib/api-tokens/creatorCheck'

import { DELETE as USER_DELETE, PATCH as USER_PATCH } from './[id]/route'
import { POST as USER_CREATE } from './route'
import { DELETE as MEMBER_REMOVE, POST as MEMBER_ADD } from '../tenants/[id]/users/route'
import { DELETE as SESSIONS_REVOKE } from '../admin/users/[id]/sessions/route'
import { POST as SERVICE_DESK_ASSIGN } from '../rbac/service-desk-assignments/route'

const now = new Date()
const PERMS = ['admin.users', 'admin.users.view', 'admin.rbac', 'admin.rbac.view', 'admin.tenants', 'admin.tenants.view', 'vm.view']

async function role(id: string, permissions: string[], extra: Record<string, unknown> = {}) {
  await prismaTest.rbacRole.create({
    data: { id, name: id, isSystem: true, createdAt: now, updatedAt: now, permissions: { create: permissions.map(permissionId => ({ permissionId })) }, ...extra },
  })
}

let seq = 0
async function user(id: string, tenantIds: string[], roleId?: string, data: Record<string, unknown> = {}) {
  await prismaTest.user.create({
    data: {
      id, email: `${id}@example.com`, tenantId: tenantIds[0], password: 'hash', totpEnabled: true, totpSecretEnc: 'seed',
      createdAt: now, updatedAt: now, authProvider: 'credentials', ...data,
    },
  })
  for (const [i, tenantId] of tenantIds.entries()) {
    await prismaTest.userTenant.create({ data: { userId: id, tenantId, isDefault: i === 0, joinedAt: now } })
  }
  if (roleId) {
    await prismaTest.rbacUserRole.create({ data: { id: `g${++seq}`, userId: id, roleId, scopeType: 'global', tenantId: tenantIds[0], grantedAt: now } })
  }
  await prismaTest.session.create({ data: { id: `s-${id}`, userId: id, createdAt: now, lastSeenAt: now } })
}

// Another caller is another request: the identity is kept per headers object.
const as = (id: string, tenantId = 'default') => {
  headersMock.mockResolvedValue(new Headers())
  sessionMock.mockResolvedValue({ user: { id, email: `${id}@example.com`, tenantId } })
}
const params = (id: string) => ({ params: Promise.resolve({ id }) })
function request(method: string, path: string, body?: unknown) {
  return new Request(`http://test.local${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
}
const patchUser = (id: string, body: unknown) => USER_PATCH(request('PATCH', `/api/v1/users/${id}`, body), params(id))
const addMember = (tenantId: string, body: unknown) => MEMBER_ADD(request('POST', `/api/v1/tenants/${tenantId}/users`, body), params(tenantId))
const removeMember = (tenantId: string, userId: string) => MEMBER_REMOVE(request('DELETE', `/api/v1/tenants/${tenantId}/users?userId=${userId}`), params(tenantId))
const endSessions = (id: string) => SESSIONS_REVOKE(request('DELETE', `/api/v1/admin/users/${id}/sessions`) as any, params(id) as any)

async function asToken(scopes: string[], entry: string, method: string, path: string) {
  const { secret } = await seedApiToken({ tenantId: 'default', scopes, createdByUserId: 'root' })
  sessionMock.mockResolvedValue(null)
  headersMock.mockResolvedValue(tokenHeaders(secret, entry, path, method))
}

const stateOf = async (id: string) => {
  const u = await prismaTest.user.findUniqueOrThrow({ where: { id }, include: { sessions: true, tenants: true, rolesAssigned: true } })
  return {
    password: u.password, totp: u.totpEnabled, sessionAlive: u.sessions.some(s => !s.revokedAt),
    tenants: u.tenants.map(t => t.tenantId).sort(), roles: u.rolesAssigned.map(r => `${r.tenantId}:${r.roleId}`).sort(),
  }
}
const FRESH = { password: null, totp: false, sessionAlive: false }
const UNTOUCHED = { password: 'hash', totp: true, sessionAlive: true }

beforeEach(async () => {
  vi.clearAllMocks()
  _resetLicenseVerdictCache()
  _resetRateLimitCounters()
  _resetCreatorCheckCache()
  vi.spyOn(_impl, 'getServerLicense').mockResolvedValue(ENTERPRISE_WITH_API_ACCESS)
  headersMock.mockResolvedValue(new Headers())
  await truncate(['audit_logs', 'api_tokens', 'rbac_service_desk_assignments', 'rbac_user_roles', 'rbac_role_permissions', 'user_tenants', 'sessions', 'users', 'tenants'])
  await prismaTest.rbacRole.deleteMany({})
  for (const id of PERMS) {
    await prismaTest.rbacPermission.upsert({ where: { id }, update: {}, create: { id, name: id, category: id.split('.')[0] } })
  }
  await seedDefaultTenant()
  for (const id of ['acme', 'beta']) {
    await prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel: 'iaas', createdAt: now, updatedAt: now } })
  }
  await role('role_super_admin', [])
  await role('role_provider_admin', PERMS)
  await role('role_viewer', ['vm.view'])
  await role('role_tenant_viewer', ['vm.view'])
  await role('role_tenant_admin', ['admin.users', 'admin.rbac', 'vm.view'])
  await role('r_users', ['admin.users'], { isSystem: false })
  await role('r_tenants', ['admin.tenants'], { isSystem: false })
  await role('r_desk', ['vm.view'], { isSystem: false, audience: 'service_desk', publishAll: true })
  await user('root', ['default'], 'role_super_admin')
  await user('padmin', ['default'], 'role_provider_admin')
  await user('usersonly', ['default'], 'r_users')
  await user('tenantsonly', ['default'], 'r_tenants')
  await user('noc', ['default'], 'role_viewer')
  await user('acme-admin', ['acme'], 'role_tenant_admin')
  await user('acme-user', ['acme'], 'role_tenant_viewer')
})

describe('an account of a customer tenant joins the provider tenant', () => {
  it.each([
    ['PATCH users', () => patchUser('acme-user', { tenantIds: ['default'] }), ['default']],
    ['PATCH users, tenant kept', () => patchUser('acme-user', { tenantIds: ['acme', 'default'] }), ['acme', 'default']],
    ['POST tenants/default/users', () => addMember('default', { userId: 'acme-user' }), ['acme', 'default']],
  ])('starts afresh through %s, and the answer says a new password is due', async (_name, call, tenants) => {
    as('root')
    const res = await call()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ credentials_reset: true, password_required: true })
    expect(await stateOf('acme-user')).toMatchObject({ ...FRESH, tenants })
  })

  it('keeps the password the same request sets', async () => {
    as('root')
    const res = await patchUser('acme-user', { tenantIds: ['acme', 'default'], password: 'a-new-password' })
    expect((await res.json()).data).toMatchObject({ credentials_reset: true, password_required: false })
    const state = await stateOf('acme-user')
    expect(state).toMatchObject({ totp: false, sessionAlive: false })
    expect(state.password).toMatch(/^\$argon2/)
  })

  it('is refused, with nothing written, when the identity provider of a customer signs it in', async () => {
    await user('acme-sso', ['acme'], 'role_tenant_viewer', { authProvider: 'oidc', oidcSub: 's', oidcConnectionId: 'acme' })
    as('root')
    for (const res of [await patchUser('acme-sso', { tenantIds: ['acme', 'default'] }), await addMember('default', { userId: 'acme-sso' })]) {
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('TENANT_IDP_ACCOUNT')
    }
    expect(await stateOf('acme-sso')).toMatchObject({ ...UNTOUCHED, tenants: ['acme'] })
  })

  it('starts afresh as well when it takes a service desk role', async () => {
    as('root')
    const res = await SERVICE_DESK_ASSIGN(request('POST', '/api/v1/rbac/service-desk-assignments', { user_id: 'acme-user', role_id: 'r_desk' }) as any)
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ credentials_reset: true, password_required: true })
    expect(await stateOf('acme-user')).toMatchObject(FRESH)
  })
})

describe('an account of the provider', () => {
  it.each([
    ['PATCH users', () => patchUser('noc', { tenantIds: ['default', 'acme'] })],
    ['POST tenants/acme/users', () => addMember('acme', { userId: 'noc' })],
    ['POST tenants/default/users, already a member', () => addMember('default', { userId: 'noc' })],
    ['service desk role', () => SERVICE_DESK_ASSIGN(request('POST', '/api/v1/rbac/service-desk-assignments', { user_id: 'noc', role_id: 'r_desk' }) as any)],
  ])('keeps its credentials and its sessions through %s', async (_name, call) => {
    as('root')
    const res = await call()
    expect(res.ok).toBe(true)
    expect((await res.json()).data?.credentials_reset ?? false).toBe(false)
    expect(await stateOf('noc')).toMatchObject(UNTOUCHED)
  })

  it('a customer account added to another customer tenant is left as it is', async () => {
    as('root')
    expect((await addMember('beta', { userId: 'acme-user' })).status).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject(UNTOUCHED)
  })
})

describe('a role given with an account or a membership', () => {
  it('needs admin.rbac on PATCH users: admin.users alone edits the account only', async () => {
    as('usersonly')
    for (const roleId of ['role_tenant_viewer', null]) {
      expect((await patchUser('acme-user', { roleId })).status).toBe(403)
    }
    expect((await patchUser('acme-user', { name: 'Renamed' })).status).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject({ roles: ['acme:role_tenant_viewer'] })
  })

  it('needs admin.rbac on POST tenants/{id}/users: admin.tenants alone adds a viewer', async () => {
    as('tenantsonly')
    expect((await addMember('beta', { userId: 'acme-user', roleId: 'role_tenant_admin' })).status).toBe(403)
    expect(await stateOf('acme-user')).toMatchObject({ tenants: ['acme'] })
    expect((await addMember('beta', { userId: 'acme-user' })).status).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject({ roles: ['acme:role_tenant_viewer', 'beta:role_tenant_viewer'] })
  })

  it('goes on for a provider admin, who holds both rights', async () => {
    as('padmin')
    expect((await patchUser('acme-user', { roleId: 'role_tenant_admin' })).status).toBe(200)
    expect((await addMember('beta', { userId: 'acme-user', roleId: 'role_tenant_admin' })).status).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject({ roles: ['acme:role_tenant_admin', 'beta:role_tenant_admin'] })
  })

  it.each([
    [['users:update'], { roleId: 'role_tenant_admin' }, 403],
    [['users:update', 'rbac:revoke'], { roleId: 'role_tenant_admin' }, 403],
    // The role replaces the viewer role acme-user holds: a right is taken back too.
    [['users:update', 'rbac:assign'], { roleId: 'role_tenant_admin' }, 403],
    [['users:update', 'rbac:assign', 'rbac:revoke'], { roleId: 'role_tenant_admin' }, 200],
    [['users:write', 'rbac:write'], { roleId: 'role_tenant_admin' }, 200],
    [['users:update', 'rbac:assign'], { roleId: null }, 403],
    [['users:update', 'rbac:revoke'], { roleId: null }, 200],
    [['users:update'], { name: 'Renamed' }, 200],
    [['users:update'], { tenantIds: ['acme', 'beta'] }, 403],
    [['users:update', 'tenants:members'], { tenantIds: ['acme', 'beta'] }, 200],
    [['users:update', 'tenants:write'], { tenantIds: ['acme', 'beta'] }, 200],
  ])('a token carrying %j sending %j to PATCH users gets %i', async (scopes, body, status) => {
    await asToken(scopes, 'user-update', 'PATCH', '/api/v1/users/acme-user')
    expect((await patchUser('acme-user', body)).status).toBe(status)
  })

  it('a token that only assigns roles gives one to a user who holds none, or only that one or an expired one', async () => {
    const patch = async () => {
      await asToken(['users:update', 'rbac:assign'], 'user-update', 'PATCH', '/api/v1/users/acme-user')
      return (await patchUser('acme-user', { roleId: 'role_tenant_admin' })).status
    }
    await prismaTest.rbacUserRole.updateMany({ where: { userId: 'acme-user' }, data: { expiresAt: new Date(0) } })
    expect(await patch()).toBe(200)
    expect(await patch()).toBe(200)
    await prismaTest.rbacUserRole.updateMany({ where: { userId: 'acme-user' }, data: { scopeType: 'global' } })
    expect(await patch()).toBe(403)
    await prismaTest.rbacUserRole.deleteMany({ where: { userId: 'acme-user' } })
    expect(await patch()).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject({ roles: ['acme:role_tenant_admin'] })
  })

  it.each([
    [['users:create'], ['acme', 'beta'], 403],
    [['users:create'], ['default', 'acme'], 403],
    [['users:create', 'tenants:members'], ['acme', 'beta'], 200],
    [['users:create'], ['default'], 200],
    [['users:create'], undefined, 200],
  ])('a token carrying %j creating a user in %j gets %i', async (scopes, tenantIds, status) => {
    await asToken(scopes, 'user-create', 'POST', '/api/v1/users')
    const res = await USER_CREATE(request('POST', '/api/v1/users', { email: 'new@example.com', password: 'long-enough-1', tenantIds }), params(''))
    expect(res.status).toBe(status)
    expect(await prismaTest.user.count({ where: { email: 'new@example.com' } })).toBe(status === 200 ? 1 : 0)
  })

  it.each([
    [['tenants:members'], { roleId: 'role_tenant_admin' }, 403],
    [['tenants:members', 'rbac:assign'], { roleId: 'role_tenant_admin' }, 200],
    [['tenants:members'], {}, 200],
  ])('a token carrying %j adding a member with %j gets %i', async (scopes, body, status) => {
    await asToken(scopes, 'tenant-user-add', 'POST', '/api/v1/tenants/beta/users')
    expect((await addMember('beta', { userId: 'acme-user', ...body })).status).toBe(status)
  })
})

describe('members of a tenant, by an administrator who is not a super admin', () => {
  it('nobody but a super admin adds or removes themselves', async () => {
    as('padmin')
    expect((await addMember('acme', { userId: 'padmin' })).status).toBe(400)
    expect((await removeMember('default', 'padmin')).status).toBe(400)
    expect(await stateOf('padmin')).toMatchObject({ tenants: ['default'], roles: ['default:role_provider_admin'] })
    as('root')
    expect((await addMember('acme', { userId: 'root' })).status).toBe(200)
  })

  it('reads another provider operator as unknown', async () => {
    as('tenantsonly')
    expect((await addMember('acme', { userId: 'padmin' })).status).toBe(404)
    expect((await removeMember('default', 'padmin')).status).toBe(404)
    expect(await stateOf('padmin')).toMatchObject({ tenants: ['default'], roles: ['default:role_provider_admin'] })
  })

  it('a super admin still manages the operators', async () => {
    as('root')
    expect((await addMember('acme', { userId: 'padmin' })).status).toBe(200)
    expect((await removeMember('acme', 'padmin')).status).toBe(200)
  })
})

describe('sessions ended by a tenant administrator', () => {
  it('stops at the accounts of its tenant alone', async () => {
    await user('shared', ['acme', 'beta'], 'role_tenant_viewer')
    as('acme-admin', 'acme')
    const res = await endSessions('shared')
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('SHARED_ACCOUNT')
    expect(await stateOf('shared')).toMatchObject({ sessionAlive: true })

    expect((await endSessions('acme-user')).status).toBe(200)
    expect(await stateOf('acme-user')).toMatchObject({ sessionAlive: false })
  })

  it('leaves a service desk account to the provider', async () => {
    await user('desk', ['acme'])
    await prismaTest.rbacServiceDeskAssignment.create({ data: { id: 'sda1', userId: 'desk', roleId: 'r_desk', allTenants: true, tenantIds: [], grantedAt: now } })
    as('acme-admin', 'acme')
    const res = await endSessions('desk')
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('SERVICE_DESK_ACCOUNT')
  })

  it('goes on for the caller themselves and from the provider tenant', async () => {
    await user('shared', ['acme', 'beta'], 'role_tenant_admin')
    as('shared', 'acme')
    expect((await endSessions('shared')).status).toBe(200)
    as('padmin')
    expect((await endSessions('shared')).status).toBe(200)
  })
})

describe('an account leaves a tenant while it belongs to another one', () => {
  const leaving = [
    ['PATCH users', 'root', 'default', () => patchUser('both', { tenantIds: ['beta'] })],
    ['DELETE tenants/acme/users', 'root', 'default', () => removeMember('acme', 'both')],
    ['DELETE users, by the tenant', 'acme-admin', 'acme', () => USER_DELETE(request('DELETE', '/api/v1/users/both'), params('both'))],
  ] as const

  it.each(leaving)('is signed out of it through %s, and keeps the other', async (_name, caller, tenantId, call) => {
    await user('both', ['acme', 'beta'], 'role_tenant_viewer')
    await prismaTest.rbacUserRole.create({ data: { id: 'g-beta', userId: 'both', roleId: 'role_tenant_viewer', scopeType: 'inherit', tenantId: 'beta', grantedAt: now } })
    as(caller, tenantId)
    expect((await call()).status).toBe(200)
    expect(await stateOf('both')).toMatchObject({ sessionAlive: false, tenants: ['beta'], roles: ['beta:role_tenant_viewer'], password: 'hash' })
  })

  it.each(leaving)('stays signed in through %s when its sessions ran in the other', async (_name, caller, tenantId, call) => {
    await user('both', ['beta', 'acme'], 'role_tenant_viewer')
    as(caller, tenantId)
    expect((await call()).status).toBe(200)
    expect(await stateOf('both')).toMatchObject({ sessionAlive: true, tenants: ['beta'] })
  })
})
