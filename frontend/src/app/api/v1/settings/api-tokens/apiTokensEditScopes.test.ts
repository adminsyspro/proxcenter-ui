import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  denied: null as Response | null, gate: null as Response | null, tenant: 'default',
  rbac: { userId: 'editor', isAdmin: false, tenantId: 'default' } as any,
  member: vi.fn<(user: string, tenant: string) => Promise<boolean>>(),
  holds: vi.fn<(user: string, tenant: string, key: string, conns: string[] | null) => Promise<boolean>>(),
  superAdmins: [] as string[], audit: vi.fn<(...a: any[]) => Promise<string>>(),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: async () => h.denied,
  getRBACContext: async () => h.rbac,
  holdsBroadPermission: h.holds,
  broadPermissionChecker: () => h.holds,
  isUserSuperAdmin: async (id: string) => h.superAdmins.includes(id),
  PERMISSIONS: { ADMIN_APITOKENS: 'admin.apitokens' },
}))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => h.tenant, userHasAccessToTenant: h.member }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ requireFeature: async () => h.gate }))
vi.mock('@/lib/audit', async () => {
  const { markAuditExplicit } = await vi.importActual<typeof import('@/lib/audit/scope')>('@/lib/audit/scope')
  return { audit: (...a: any[]) => { markAuditExplicit(); return h.audit(...a) } }
})

import { seedApiToken, seedDefaultTenant } from '@/__tests__/setup/apiTokens'
import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { ALL_SCOPE_IDS, FLEET_SCOPE_IDS } from '@/lib/api-tokens/scopes'

import { PATCH } from './[id]/route'
import { GET } from './grantable-scopes/route'

const now = new Date()
const save = (id: string, scopes: unknown, previous: unknown) => callRoute(PATCH, { method: 'PATCH', params: { id }, body: { scopes, previous } })
const edit = async (id: string, scopes: unknown) =>
  save(id, scopes, (await prismaTest.apiToken.findUnique({ where: { id } }))?.scopes ?? [])
const stored = async (id: string) => (await prismaTest.apiToken.findUnique({ where: { id } }))!.scopes
const ask = async (id: string) => callRoute(GET, { searchParams: { tokenId: id } } as any)
const seedTenant = (id: string, operatingModel: string) =>
  prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel, apiSelfService: true, createdAt: now, updatedAt: now } })

beforeEach(async () => {
  Object.assign(h, { denied: null, gate: null, tenant: 'default', superAdmins: [], rbac: { userId: 'editor', isAdmin: false, tenantId: 'default' } })
  h.member.mockReset().mockResolvedValue(true)
  h.holds.mockReset().mockResolvedValue(true)
  h.audit.mockReset().mockResolvedValue('audit')
  await truncate(['api_tokens', 'tenants', 'users', 'provider_connections', 'Connection'])
  await seedDefaultTenant()
  for (const id of ['editor', 'creator', 'account']) {
    await prismaTest.user.create({ data: { id, email: `${id}@test.local`, serviceAccount: id === 'account', createdAt: now, updatedAt: now } })
  }
})

describe('PATCH /api/v1/settings/api-tokens/{id}', () => {
  it('changes the scopes only, and journals what was added and removed', async () => {
    const { id } = await seedApiToken({ scopes: ['mcp:use', 'alerts:read'], createdByUserId: 'creator', connectionIds: ['c1'] })
    const before = await prismaTest.apiToken.findUnique({ where: { id } })
    const res = await edit(id, ['vms:power', 'vms:read', 'mcp:use'])

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect([...body.data.scopes].sort()).toEqual(['mcp:use', 'vms:power', 'vms:read'])
    expect(JSON.stringify(body)).not.toContain(before!.tokenHash)
    const after = await prismaTest.apiToken.findUnique({ where: { id } })
    expect({ ...after, scopes: null, updatedAt: null }).toEqual({ ...before, scopes: null, updatedAt: null })
    const [entry] = h.audit.mock.calls[0]
    expect(entry).toMatchObject({ action: 'apitoken.update', resourceId: id, details: { tenantId: 'default', removed: ['alerts:read'] } })
    expect([...entry.details.added].sort()).toEqual(['vms:power', 'vms:read'])
    // The right is judged on the tenant and the connections of the token, for both people.
    for (const user of ['editor', 'creator']) expect(h.holds).toHaveBeenCalledWith(user, 'default', expect.any(String), ['c1'])
  })

  it('is refused without the permission, without the licence, on an unknown, hidden or revoked token, and on a bad list', async () => {
    const { id } = await seedApiToken({ scopes: ['vms:read'] })
    for (const scopes of [[], ['nope'], 'vms:read', undefined]) expect((await edit(id, scopes)).status).toBe(400)
    expect((await edit('nope', ['vms:read'])).status).toBe(404)
    const revoked = await seedApiToken({ revokedAt: now })
    expect((await edit(revoked.id, ['nodes:read'])).status).toBe(409)
    await seedTenant('t2', 'msp')
    h.tenant = 't2'
    expect((await edit(id, ['nodes:read'])).status).toBe(404)
    expect((await ask(id)).status).toBe(404)
    h.tenant = 'default'
    h.gate = new Response('{}', { status: 402 })
    expect((await edit(id, ['nodes:read'])).status).toBe(402)
    h.denied = new Response('{}', { status: 403 })
    expect((await edit(id, ['nodes:read'])).status).toBe(403)
    expect(await stored(id)).toEqual(['vms:read'])
    expect(h.audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'apitoken.update' }), expect.anything())
  })

  it('never adds a right the editor does not hold, and takes one away without holding it', async () => {
    h.holds.mockImplementation(async user => user !== 'editor')
    const { id } = await seedApiToken({ scopes: ['vms:read', 'vms:power', 'vms:delete'], createdByUserId: 'creator' })
    const res = await edit(id, ['vms:read', 'vms:power', 'vms:delete', 'vms:migrate'])
    expect(res.status).toBe(403)
    expect(await readJson<any>(res)).toEqual({ error: 'You cannot grant a scope you do not hold', scope: 'vms:migrate' })

    expect((await edit(id, ['vms:read', 'vms:power'])).status).toBe(200)
    expect(await stored(id)).toEqual(['vms:read', 'vms:power'])
    // Taken away, it takes the right to grant it to bring it back.
    expect((await edit(id, ['vms:read', 'vms:power', 'vms:delete'])).status).toBe(403)
  })

  it('never gives the holder of the secret more than its creator may do, even from a super admin', async () => {
    h.rbac = { userId: 'editor', isAdmin: true, tenantId: 'default' }
    h.superAdmins = ['editor']
    h.holds.mockImplementation(async user => user !== 'creator')
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator' })
    const res = await edit(id, ['vms:read', 'vms:delete'])
    expect(res.status).toBe(400)
    expect(await readJson<any>(res)).toMatchObject({ scope: 'vms:delete', error: expect.stringContaining('rotate the token') })
    // A plain read follows the token alone, as on creation.
    expect((await edit(id, ['vms:read', 'nodes:read'])).status).toBe(200)

    const orphan = await seedApiToken({ scopes: ['vms:read'], createdByUserId: null })
    expect((await edit(orphan.id, ['vms:read', 'vms:delete'])).status).toBe(400)
  })

  it('bounds a service account token by the account, reads included', async () => {
    h.holds.mockImplementation(async user => user !== 'account')
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator', serviceAccountId: 'account' })
    const res = await edit(id, ['vms:read', 'nodes:read'])
    expect(res.status).toBe(400)
    expect(await readJson<any>(res)).toMatchObject({ scope: 'nodes:read', error: expect.stringContaining('service account') })
  })

  it('takes a member of the tenant to add a right, not to take one away', async () => {
    await seedTenant('t2', 'msp')
    h.member.mockImplementation(async user => user !== 'editor')
    const { id } = await seedApiToken({ tenantId: 't2', scopes: ['vms:read', 'alerts:read'], createdByUserId: 'creator' })
    expect((await edit(id, ['vms:read', 'alerts:read', 'nodes:read'])).status).toBe(403)
    expect((await readJson<any>(await ask(id))).data.grantable.sort()).toEqual(['alerts:read', 'vms:read'])
    expect((await edit(id, ['vms:read'])).status).toBe(200)
  })

  it('keeps the scopes closed to the tenant or to the perimeter out', async () => {
    await seedTenant('vdc', 'iaas')
    const tenant = await seedApiToken({ tenantId: 'vdc', scopes: ['vms:read'], createdByUserId: 'creator' })
    for (const scope of ['mcp:use', 'tenants:read']) expect((await edit(tenant.id, ['vms:read', scope])).status, scope).toBe(400)
    const restricted = await seedApiToken({ scopes: ['vms:read'], connectionIds: ['c1'], createdByUserId: 'creator' })
    expect((await edit(restricted.id, ['vms:read', FLEET_SCOPE_IDS[0]])).status).toBe(400)
  })

  it('fails closed when the rights cannot be read or the journal cannot be written', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator' })
    h.audit.mockRejectedValueOnce(new Error('audit store down at /srv/app'))
    const res = await edit(id, ['nodes:read'])
    expect(res.status).toBe(500)
    expect(await readJson<any>(res)).toEqual({ error: 'Internal server error' })
    h.holds.mockRejectedValue(new Error('db down'))
    expect((await edit(id, ['vms:read', 'vms:power'])).status).toBe(503)
    expect(await stored(id)).toEqual(['vms:read'])
    log.mockRestore()
  })

  it('never brings back a right taken away while the dialog was open', async () => {
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator' })
    const res = await save(id, ['vms:read', 'vms:delete', 'alerts:read'], ['vms:read', 'vms:delete'])
    expect(res.status).toBe(409)
    expect((await save(id, ['alerts:read'], undefined)).status).toBe(400)
    expect(await stored(id)).toEqual(['vms:read'])
  })

  it('adds nothing lasting to the token of a super admin on behalf of someone who is not', async () => {
    h.superAdmins = ['creator']
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator' })
    const res = await edit(id, ['vms:read', 'vms:delete'])
    expect(res.status).toBe(400)
    expect(await readJson<any>(res)).toMatchObject({ scope: 'vms:delete', error: expect.stringContaining('Only the creator') })
    expect((await edit(id, ['vms:read', 'nodes:read'])).status).toBe(200)

    h.superAdmins = ['creator', 'editor']
    h.rbac = { userId: 'editor', isAdmin: true, tenantId: 'default' }
    expect((await edit(id, ['vms:read', 'vms:delete'])).status).toBe(200)
  })

  it('adds nothing to the token of another tenant whose tokens the provider manages alone', async () => {
    await seedTenant('t2', 'msp')
    await prismaTest.tenant.create({ data: { id: 'closed', slug: 'closed', name: 'closed', operatingModel: 'msp', createdAt: now, updatedAt: now } })
    h.tenant = 't2'
    h.rbac = { userId: 'editor', isAdmin: true, tenantId: 't2' }
    const { id } = await seedApiToken({ tenantId: 'closed', scopes: ['vms:read'], createdByUserId: 'creator' })
    expect((await edit(id, ['vms:read', 'nodes:read'])).status).toBe(403)
  })

  it('leaves alone a token that changed since it was read', async () => {
    const { id } = await seedApiToken({ scopes: ['vms:read'], createdByUserId: 'creator' })
    h.holds.mockImplementation(async () => {
      await prismaTest.apiToken.update({ where: { id }, data: { scopes: ['alerts:read'] } })
      return true
    })
    expect((await edit(id, ['vms:read', 'vms:power'])).status).toBe(409)
    expect(await stored(id)).toEqual(['alerts:read'])
  })
})

describe('GET grantable-scopes?tokenId', () => {
  it('answers what the token has and what can be added to it', async () => {
    h.holds.mockImplementation(async user => user !== 'creator')
    const { id } = await seedApiToken({ scopes: ['vms:read', 'vms:delete', 'storage:write'], createdByUserId: 'creator' })
    const { data } = await readJson<any>(await ask(id))
    expect(data.current).toEqual(['vms:read', 'vms:delete', 'storage:write'])
    expect(data.grantable).toEqual(expect.arrayContaining(['vms:delete', 'storage:write', 'nodes:read', 'mcp:use']))
    // The whole scope covers its parts: one of them can be taken out of it.
    expect(data.grantable.filter((s: string) => s.startsWith('storage:')).length).toBeGreaterThan(3)
    for (const scope of ['vms:migrate', 'backups:write', 'users:read']) expect(data.grantable).not.toContain(scope)

    h.holds.mockResolvedValue(true)
    expect((await readJson<any>(await ask(id))).data.grantable).toEqual([...ALL_SCOPE_IDS])
  })
})
