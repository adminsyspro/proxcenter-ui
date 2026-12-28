import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

const { headersMock, principalMock } = vi.hoisted(() => ({
  headersMock: vi.fn(async () => new Headers({ 'x-forwarded-for': '6.6.6.6', 'user-agent': 'portal-peer' })),
  principalMock: vi.fn(async () => ({ ok: true, principal: { userId: 'admin1', userEmail: 'admin@x' } })),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('@/lib/auth/principal', () => ({
  getPrincipal: principalMock,
  getTokenPrincipalContext: vi.fn(async () => ({ principal: null, rejected: false })),
}))

const { auditVdiPortal } = await import('./audit')

const call = { portalId: 'portal1', ip: '203.0.113.7', ua: 'Mozilla/5.0', usr: { realm: 'r1', sub: 'u1' } }
const user = { id: 'vu1', realmId: 'r1', tenantId: 'default', subject: 'u1', email: 'alice@corp.test' } as never

beforeEach(async () => {
  vi.clearAllMocks()
  await truncate(['audit_logs'])
})

describe('auditVdiPortal', () => {
  it('writes the actor as the portal user: no ProxCenter user, email, claims ip/ua, source vdi-portal', async () => {
    await auditVdiPortal({ action: 'vdi.session.start', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'v-1', details: { protocol: 'novnc' } }, call, user)
    const rows = await prismaTest.auditLog.findMany()
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.userId).toBeNull()
    expect(row.userEmail).toBe('alice@corp.test')
    expect(row.ipAddress).toBe('203.0.113.7')
    expect(row.userAgent).toBe('Mozilla/5.0')
    expect(row.source).toBe('vdi-portal')
    expect(row.category).toBe('vdi')
    expect(row.action).toBe('vdi.session.start')
    expect(row.tenantId).toBe('default')
    expect(row.status).toBe('success')
    expect(row).toMatchObject({ resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'v-1' })
    expect(row.details).toEqual({ protocol: 'novnc', vdiUserId: 'vu1', portalId: 'portal1', realmId: 'r1' })
  })

  it.each([
    ['their name when they have no email', { email: '', displayName: 'Alice Martin' }, 'Alice Martin'],
    ['their subject when they have no name either', { email: '', displayName: null }, 'u1'],
    ['their email when they have both', { displayName: 'Alice Martin' }, 'alice@corp.test'],
  ])('names the actor by %s', async (_what, over, name) => {
    await auditVdiPortal({ action: 'vdi.session.end' }, call, { ...(user as object), ...over } as never)
    expect((await prismaTest.auditLog.findFirstOrThrow()).userEmail).toBe(name)
  })

  it('never reads the admin session or the request headers', async () => {
    await auditVdiPortal({ action: 'vdi.session.end' }, call, user)
    expect(principalMock).not.toHaveBeenCalled()
    expect(headersMock).not.toHaveBeenCalled()
  })

  it('keeps the identity fields of the call over a caller supplied copy', async () => {
    await auditVdiPortal({ action: 'vdi.session.end', details: { vdiUserId: 'forged', portalId: 'forged', realmId: 'forged' } }, call, user)
    const row = await prismaTest.auditLog.findFirstOrThrow()
    expect(row.details).toEqual({ vdiUserId: 'vu1', portalId: 'portal1', realmId: 'r1' })
  })

  it('records a failure status and a call without a user', async () => {
    await auditVdiPortal({ action: 'vdi.session.start', status: 'failure' }, { ...call, usr: null }, null)
    const row = await prismaTest.auditLog.findFirstOrThrow()
    expect(row).toMatchObject({ userId: null, userEmail: null, status: 'failure', source: 'vdi-portal', ipAddress: '203.0.113.7' })
    expect(row.details).toEqual({ portalId: 'portal1' })
  })

  it('stores an empty claim as no address and no agent', async () => {
    await auditVdiPortal({ action: 'vdi.session.end' }, { ...call, ip: '', ua: '' }, user)
    const row = await prismaTest.auditLog.findFirstOrThrow()
    expect(row.ipAddress).toBeNull()
    expect(row.userAgent).toBeNull()
  })
})
