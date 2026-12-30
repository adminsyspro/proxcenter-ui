/**
 * The provider works on a connection an MSP tenant owns: the routes that read
 * one connection by id used to look for it in the provider tenant only and
 * answered "Connection not found" (SSH test, check, edit, node SSH address...).
 * Real routes, real RBAC and real tenant clients over the test database; only
 * the session, the secrets and what leaves the process are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  headers: vi.fn<() => Promise<Headers>>(),
  session: vi.fn<() => Promise<any>>(),
  runCheck: vi.fn(),
  detectCeph: vi.fn(),
}))

vi.mock('next/headers', () => ({ headers: m.headers }))
vi.mock('next-auth', () => ({ getServerSession: m.session }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('@/lib/crypto/secret', () => ({ encryptSecret: (s: string) => `enc:${s}`, decryptSecret: (s: string) => `plain:${s}` }))
vi.mock('@/lib/connections/check/runConnectionCheck', () => ({ runConnectionCheck: (...a: unknown[]) => m.runCheck(...a) }))
vi.mock('@/lib/ceph/cephNode', async (orig) => ({ ...(await orig<Record<string, unknown>>()), detectCeph: (...a: unknown[]) => m.detectCeph(...a) }))
vi.mock('@/lib/orchestrator/client', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  orchestratorFetch: async () => ({}),
}))

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { seedDefaultTenant } from '@/__tests__/setup/apiTokens'
import { invalidateConnectionCache } from '@/lib/connections/getConnection'
import { buildPbsUpdateRequest } from '@/lib/pbs/updateRun'

import * as check from '@/app/api/v1/connections/[id]/check/route'
import * as detectCephRoute from '@/app/api/v1/connections/[id]/detect-ceph/route'
import * as connection from '@/app/api/v1/connections/[id]/route'
import * as testSsh from '@/app/api/v1/connections/[id]/test-ssh/route'
import * as host from '@/app/api/v1/hosts/[id]/route'
import * as hostTags from '@/app/api/v1/hosts/tags/route'
import * as preflight from '@/app/api/v1/orchestrator/rolling-updates/preflight/route'
import * as tagEntities from '@/app/api/v1/tags/entities/route'

const now = new Date()
const RIGHTS = ['connection.manage', 'connection.view', 'admin.settings', 'automation.execute', 'node.manage', 'backup.view']
const fetchMock = vi.fn()

async function tenant(id: string) {
  await prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel: 'msp', createdAt: now, updatedAt: now } })
}

async function pve(id: string, tenantId: string) {
  const row = prismaTest.connection.create({
    data: {
      id, tenantId, type: 'pve', name: id, baseUrl: `https://${id}.lab:8006`, insecureTLS: true, apiTokenEnc: 't',
      sshEnabled: true, sshPort: 22, sshUser: 'root', sshAuthMethod: 'key', sshKeyEnc: 'k', tags: `tag-${id}`,
    },
  })
  // A pool connection and its provider_connections row commit together (deferred trigger).
  if (tenantId === 'default') await prismaTest.$transaction([row, prismaTest.providerConnection.create({ data: { connectionId: id } })])
  else await row
  await prismaTest.managedHost.create({ data: { id: `h-${id}`, tenantId, connectionId: id, node: 'pve1' } })
}

/** Sign in a user holding RIGHTS in its tenant, on everything or on one connection. */
async function signIn(tenantId: string, onConnection?: string) {
  await prismaTest.user.create({ data: { id: 'u1', email: 'u1@example.com', tenantId, createdAt: now, updatedAt: now } })
  await prismaTest.userTenant.create({ data: { userId: 'u1', tenantId, isDefault: true, joinedAt: now } })
  await prismaTest.rbacUserRole.create({
    data: {
      id: 'g1', userId: 'u1', roleId: 'role_ops', tenantId, grantedAt: now,
      ...(onConnection ? { scopeType: 'connection', scopeTarget: onConnection } : { scopeType: 'global' }),
    },
  })
  m.session.mockResolvedValue({ user: { id: 'u1', email: 'u1@example.com', tenantId } })
}

/** Each route on the connection `client-pve`, owned by the MSP tenant `client`. */
const params = { id: 'client-pve' }
const ROUTES: [string, () => Promise<Response>][] = [
  ['POST test-ssh', () => callRoute(testSsh.POST, { params, body: {} })],
  ['POST check', () => callRoute(check.POST, { params, body: {} })],
  ['POST detect-ceph', () => callRoute(detectCephRoute.POST, { params, body: {} })],
  ['PATCH connection', () => callRoute(connection.PATCH, { method: 'PATCH', params, body: { sshUser: 'ops' } })],
  ['PATCH host', () => callRoute(host.PATCH, { method: 'PATCH', params: { id: 'h-client-pve' }, body: { sshPort: 2201 } })],
  ['PATCH host tags', () => callRoute(hostTags.PATCH, { method: 'PATCH', body: { connectionId: 'client-pve', node: 'pve2', tags: 'rack-4' } })],
  ['POST rolling-updates/preflight', () => callRoute(preflight.POST, { body: { connection_id: 'client-pve', config: {} } })],
]

beforeEach(async () => {
  vi.clearAllMocks()
  invalidateConnectionCache()
  m.headers.mockResolvedValue(new Headers())
  m.runCheck.mockResolvedValue([])
  m.detectCeph.mockResolvedValue({ hasCeph: true, node: 'pve1' })
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ success: true, nodes: [] }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  await truncate(['audit_logs', 'rbac_user_roles', 'rbac_role_permissions', 'user_tenants', 'users', 'provider_connections', 'ManagedHost', 'Connection', 'tenants'])
  await prismaTest.rbacRole.deleteMany({})
  await seedDefaultTenant()
  await tenant('client')
  await tenant('other')
  await prismaTest.rbacPermission.deleteMany({ where: { name: { in: RIGHTS }, id: { notIn: RIGHTS } } })
  for (const id of RIGHTS) await prismaTest.rbacPermission.upsert({ where: { id }, update: {}, create: { id, name: id, category: 'test' } })
  await prismaTest.rbacRole.create({
    data: { id: 'role_ops', name: 'Ops', createdAt: now, updatedAt: now, permissions: { create: RIGHTS.map(permissionId => ({ permissionId })) } },
  })
  await pve('pool-pve', 'default')
  await pve('client-pve', 'client')
})

const clientRows = async () => JSON.stringify([
  await prismaTest.connection.findUnique({ where: { id: 'client-pve' } }),
  await prismaTest.managedHost.findMany({ where: { connectionId: 'client-pve' }, orderBy: { node: 'asc' } }),
])

describe.each([['the provider', 'default'], ['the tenant that owns it', 'client']])('%s reaches a connection owned by an MSP tenant', (_label, tenantId) => {
  it.each(ROUTES)('%s', async (_name, call) => {
    await signIn(tenantId)
    const res = await call()
    expect({ status: res.status, body: res.status === 200 ? null : await readJson(res) }).toEqual({ status: 200, body: null })
  })
})

describe.each([
  ['another MSP tenant', 'other', undefined],
  ['a provider user whose grants name another connection', 'default', 'pool-pve'],
])('%s does not', (_label, tenantId, onConnection) => {
  it.each(ROUTES)('%s', async (_name, call) => {
    const before = await clientRows()
    await signIn(tenantId, onConnection)
    expect([403, 404]).toContain((await call()).status)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(m.runCheck).not.toHaveBeenCalled()
    expect(await clientRows()).toBe(before)
  })
})

describe('what the provider writes stays with the owner', () => {
  it('sends the stored credentials to the SSH test', async () => {
    await signIn('default')
    await ROUTES[0][1]()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/connections\/client-pve\/test-ssh$/)
    expect(JSON.parse(init.body)).toMatchObject({ sshEnabled: true, sshKey: 'plain:k' })
  })

  it('leaves the connection, and the host row it creates, in the MSP tenant', async () => {
    await signIn('default')
    await callRoute(connection.PATCH, { method: 'PATCH', params, body: { sshUser: 'ops' } })
    await callRoute(hostTags.PATCH, { method: 'PATCH', body: { connectionId: 'client-pve', node: 'pve2', tags: 'rack-4' } })
    expect(await prismaTest.connection.findUnique({ where: { id: 'client-pve' } })).toMatchObject({ tenantId: 'client', sshUser: 'ops' })
    expect(await prismaTest.managedHost.findMany({ where: { node: 'pve2' } })).toMatchObject([{ tenantId: 'client', tags: 'rack-4' }])
  })

  it('finds the SSH access of a backup server the tenant owns', async () => {
    await prismaTest.connection.create({
      data: { id: 'client-pbs', tenantId: 'client', type: 'pbs', name: 'PBS', baseUrl: 'https://pbs.lab:8007', apiTokenEnc: 't', sshEnabled: true, sshAuthMethod: 'key', sshKeyEnc: 'k' },
    })
    await signIn('default')
    expect(await buildPbsUpdateRequest('client-pbs', { autoReboot: false, rebootTimeout: 900, datastoreReadOnly: false } as any)).toMatchObject({ ok: true })
  })
})

describe('GET /api/v1/tags/entities', () => {
  it.each([
    ['the provider sees the tags of the whole fleet', 'default', undefined, ['client-pve', 'pool-pve']],
    ['a provider user sees those of its connections', 'default', 'pool-pve', ['pool-pve']],
    ['an MSP tenant sees its own', 'client', undefined, ['client-pve']],
    ['another MSP tenant sees none of them', 'other', undefined, []],
  ])('%s', async (_label, tenantId, onConnection, expected) => {
    await signIn(tenantId, onConnection)
    const { data } = await readJson<any>(await callRoute(tagEntities.GET as any))
    expect(data.filter((e: any) => e.entityType === 'cluster').map((e: any) => e.id).sort()).toEqual(expected)
  })
})
