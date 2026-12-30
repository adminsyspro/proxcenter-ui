/**
 * An account joins the provider while requests sent by its former
 * administrators, or by its holder, are still on their way: none of them may
 * write a credential after the reset. Real routes and real rows; the requests
 * are held where the password is hashed, between their checks and their write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  session: vi.fn<() => Promise<any>>(),
  sid: vi.fn<() => Promise<string | null>>(),
  hash: vi.fn<(password: string) => Promise<string>>(),
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next-auth', () => ({ getServerSession: m.session }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('@/lib/auth/currentSession', () => ({ currentSid: m.sid }))
vi.mock('@/lib/auth/password', async io => ({ ...(await io<typeof import('@/lib/auth/password')>()), hashPassword: m.hash }))
vi.mock('@/lib/auth/enroll-token', () => ({ verifyEnrollToken: async () => ({ userId: 'acme-user', secretEnc: 'new-seed' }) }))
vi.mock('@/lib/auth/totp', async io => ({ ...(await io<typeof import('@/lib/auth/totp')>()), checkTotpCode: () => true }))
vi.mock('@/lib/crypto/secret', async io => ({ ...(await io<typeof import('@/lib/crypto/secret')>()), decryptSecret: (s: string) => s }))

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { ENTERPRISE_WITH_API_ACCESS, seedDefaultTenant } from '@/__tests__/setup/apiTokens'
import { handOverToProvider } from '@/lib/auth/accountHandover'
import { _impl } from '@/lib/auth/requireEnterprise'
import { addUserToTenant } from '@/lib/tenant'

import { POST as ENROLL_VERIFY } from '../auth/2fa/enroll/verify/route'
import { POST as SERVICE_DESK_ASSIGN } from '../rbac/service-desk-assignments/route'
import { POST as MEMBER_ADD } from '../tenants/[id]/users/route'
import { PATCH as USER_PATCH } from './[id]/route'

const now = new Date()
const PERMS = ['admin.users', 'admin.rbac', 'admin.tenants', 'vm.view']

async function role(id: string, permissions: string[], extra: Record<string, unknown> = {}) {
  await prismaTest.rbacRole.create({
    data: { id, name: id, isSystem: true, createdAt: now, updatedAt: now, permissions: { create: permissions.map(permissionId => ({ permissionId })) }, ...extra },
  })
}
async function user(id: string, tenantId: string, roleId: string) {
  await prismaTest.user.create({
    data: { id, email: `${id}@example.com`, tenantId, password: 'hash', createdAt: now, updatedAt: now, authProvider: 'credentials' },
  })
  await prismaTest.userTenant.create({ data: { userId: id, tenantId, isDefault: true, joinedAt: now } })
  await prismaTest.rbacUserRole.create({ data: { id: `g-${id}`, userId: id, roleId, scopeType: 'global', tenantId, grantedAt: now } })
  await prismaTest.session.create({ data: { id: `s-${id}`, userId: id, createdAt: now, lastSeenAt: now } })
}

const as = (id: string, tenantId: string) => {
  m.session.mockResolvedValue({ user: { id, email: `${id}@example.com`, tenantId } })
  m.sid.mockResolvedValue(`s-${id}`)
}
const send = (route: any, method: string, body: unknown, id = '') =>
  route(new Request('http://test.local/', { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id }) }) as Promise<Response>

const account = async () => {
  const u = await prismaTest.user.findUniqueOrThrow({ where: { id: 'acme-user' }, include: { sessions: true } })
  return { password: u.password, totp: u.totpEnabled, enabled: u.enabled, name: u.name, alive: u.sessions.some(s => !s.revokedAt) }
}
const RESET = { password: null, totp: false, enabled: true, alive: false }

/** The next password change stops at the hash: `reached` tells it is there, `resume` lets it go on. */
function holdNextHash() {
  let resume = () => {}
  const held = new Promise<void>(r => { resume = r })
  const reached = new Promise<void>(there => {
    m.hash.mockImplementationOnce(async () => { there(); await held; return 'attacker-hash' })
  })
  return { reached, resume }
}

beforeEach(async () => {
  vi.clearAllMocks()
  m.hash.mockImplementation(async p => `hashed:${p}`)
  vi.spyOn(_impl, 'getServerLicense').mockResolvedValue(ENTERPRISE_WITH_API_ACCESS)
  await truncate(['audit_logs', 'rbac_service_desk_assignments', 'rbac_user_roles', 'rbac_role_permissions', 'user_tenants', 'sessions', 'users', 'tenants'])
  await prismaTest.rbacRole.deleteMany({})
  for (const id of PERMS) {
    await prismaTest.rbacPermission.upsert({ where: { id }, update: {}, create: { id, name: id, category: id.split('.')[0] } })
  }
  await seedDefaultTenant()
  await prismaTest.tenant.create({ data: { id: 'acme', slug: 'acme', name: 'acme', operatingModel: 'iaas', createdAt: now, updatedAt: now } })
  await role('role_super_admin', [])
  await role('role_viewer', ['vm.view'])
  await role('role_tenant_viewer', ['vm.view'])
  await role('role_tenant_admin', ['admin.users', 'vm.view'])
  await role('r_desk', ['vm.view'], { isSystem: false, audience: 'service_desk', publishAll: true })
  await user('root', 'default', 'role_super_admin')
  await user('acme-admin', 'acme', 'role_tenant_admin')
  await user('acme-user', 'acme', 'role_tenant_viewer')
})

const JOINS: Array<[string, () => Promise<Response>]> = [
  ['PATCH users', () => send(USER_PATCH, 'PATCH', { tenantIds: ['acme', 'default'] }, 'acme-user')],
  ['POST tenants/default/users', () => send(MEMBER_ADD, 'POST', { userId: 'acme-user' }, 'default')],
  ['a service desk role', () => send(SERVICE_DESK_ASSIGN, 'POST', { user_id: 'acme-user', role_id: 'r_desk' })],
]

describe.each(JOINS)('a password change on its way while the account joins through %s', (_name, join) => {
  it('is refused when its tenant administrator sent it', async () => {
    const hash = holdNextHash()
    as('acme-admin', 'acme')
    const late = send(USER_PATCH, 'PATCH', { password: 'known-to-acme' }, 'acme-user')
    await hash.reached
    as('root', 'default')
    expect((await join()).ok).toBe(true)
    hash.resume()
    expect((await late).status).toBe(403)
    expect(await account()).toMatchObject(RESET)
  })

  it('is refused when its holder sent it, from a session the reset ended', async () => {
    const hash = holdNextHash()
    as('acme-user', 'acme')
    const late = send(USER_PATCH, 'PATCH', { password: 'known-to-acme', name: 'Late' }, 'acme-user')
    await hash.reached
    as('root', 'default')
    expect((await join()).ok).toBe(true)
    hash.resume()
    expect((await late).status).toBe(401)
    expect(await account()).toMatchObject({ ...RESET, name: null })
  })
})

describe('the reset and the membership', () => {
  it('are one step: a write meanwhile waits for both, then sees them', async () => {
    let resume = () => {}
    const held = new Promise<void>(r => { resume = r })
    let joined = () => {}
    const reached = new Promise<void>(r => { joined = r })
    const join = handOverToProvider('acme-user', async tx => {
      await addUserToTenant('acme-user', 'default', false, tx)
      joined()
      await held
    })
    await reached
    as('acme-admin', 'acme')
    let answered = false
    const late = send(USER_PATCH, 'PATCH', { password: 'known-to-acme' }, 'acme-user').finally(() => { answered = true })
    await new Promise(r => setTimeout(r, 400))
    expect(answered).toBe(false)
    resume()
    expect(await join).toMatchObject({ credentialsReset: true })
    expect((await late).status).toBe(403)
    expect(await account()).toMatchObject(RESET)
  })

  it('leave everything as it was when the account cannot join', async () => {
    await expect(handOverToProvider('acme-user', async () => { throw new Error('no') })).rejects.toThrow('no')
    expect(await account()).toMatchObject({ password: 'hash', alive: true })
  })
})

describe('a second factor enrolled from a session the reset has ended', () => {
  it('is refused, with nothing written', async () => {
    as('acme-user', 'acme')
    await prismaTest.session.update({ where: { id: 's-acme-user' }, data: { revokedAt: now } })
    expect((await send(ENROLL_VERIFY, 'POST', { enrollToken: 't', code: '123456' })).status).toBe(401)
    expect(await account()).toMatchObject({ totp: false })
  })

  it('goes on from a live session', async () => {
    as('acme-user', 'acme')
    expect((await send(ENROLL_VERIFY, 'POST', { enrollToken: 't', code: '123456' })).status).toBe(200)
    expect(await account()).toMatchObject({ totp: true })
  })
})

describe('without a race', () => {
  it('a tenant administrator and the holder still change the password, which ends the sessions', async () => {
    as('acme-admin', 'acme')
    expect((await send(USER_PATCH, 'PATCH', { password: 'new-password-1' }, 'acme-user')).status).toBe(200)
    expect(await account()).toMatchObject({ password: 'hashed:new-password-1', alive: false })
    await prismaTest.session.create({ data: { id: 's2', userId: 'acme-user', createdAt: now, lastSeenAt: now } })
    as('acme-user', 'acme')
    m.sid.mockResolvedValue('s2')
    expect((await send(USER_PATCH, 'PATCH', { password: 'new-password-2' }, 'acme-user')).status).toBe(200)
    expect(await account()).toMatchObject({ password: 'hashed:new-password-2', alive: false })
  })
})
