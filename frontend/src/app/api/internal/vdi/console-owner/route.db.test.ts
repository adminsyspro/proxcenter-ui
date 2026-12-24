/**
 * roadmap#285: does the VDI session behind a console id belong to a VdiUser?
 * Read without consuming the console id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { putMultiUse, putSingleUse, readMultiUse } from '@/lib/console/session'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { POST } = await import('./route')

const ok = { 'X-Internal-Caller': 'proxcenter-ws-proxy', 'X-Internal-Secret': 'vdi-secret' }
const req = (body: unknown, headers: Record<string, string> = ok) =>
  new Request('http://localhost/api/internal/vdi/console-owner', { method: 'POST', headers, body: JSON.stringify(body) })
const ask = async (body: Record<string, unknown>) => (await (await POST(req({ portalId: 'portal1', ...body }))).json()).owned

beforeEach(async () => {
  process.env.APP_SECRET = 'vdi-secret'
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_portals'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiPortal.createMany({ data: [{ id: 'portal1', name: 'one', publicKey: 'k' }, { id: 'portal2', name: 'two', publicKey: 'k' }] })
  await prismaTest.vdiPortalRealm.createMany({ data: [{ portalId: 'portal1', realmId: 'r1' }, { portalId: 'portal2', realmId: 'r1' }] })
  await prismaTest.vdiUser.createMany({ data: [
    { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'sub-1', email: 'u1@x' },
    { id: 'u2', realmId: 'r1', tenantId: 'default', subject: 'sub-2', email: 'u2@x' },
  ] })
  await prismaTest.vdiPool.create({ data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'p', templateVmid: 28600, templateNode: 'pve1', namePattern: 'v-{n}', minSize: 1, maxSize: 1, spareCount: 0 } })
  await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'v-1', state: 'in_use', assignedVdiUserId: 'u1' } })
  await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc' } })
})

describe('POST /api/internal/vdi/console-owner', () => {
  it('refuses a caller without the internal secret', async () => {
    const res = await POST(req({ kind: 'console', sessionId: 'x', realm: 'r1', sub: 'sub-1' }, { 'X-Internal-Caller': 'proxcenter-ws-proxy' }))
    expect(res.status).toBe(403)
  })

  it('says yes for the VdiUser of the session, for a console and for a SPICE id, without consuming it', async () => {
    const c = putSingleUse({ vdiSessionId: 's1' })
    const sp = putMultiUse({ vdiSessionId: 's1' })
    expect(await ask({ kind: 'console', sessionId: c, realm: 'r1', sub: 'sub-1' })).toBe(true)
    expect(await ask({ kind: 'spice', sessionId: sp, realm: 'r1', sub: 'sub-1' })).toBe(true)
    expect(readMultiUse(c)).not.toBeNull()
  })

  it('says no for another VdiUser, another realm, or an unknown user', async () => {
    const c = putSingleUse({ vdiSessionId: 's1' })
    expect(await ask({ kind: 'console', sessionId: c, realm: 'r1', sub: 'sub-2' })).toBe(false)
    expect(await ask({ kind: 'console', sessionId: c, realm: 'r2', sub: 'sub-1' })).toBe(false)
    expect(await ask({ kind: 'console', sessionId: c, realm: 'r1', sub: 'nobody' })).toBe(false)
  })

  it('says no for an unknown or expired console id, a console without a VDI session, or an ended one', async () => {
    expect(await ask({ kind: 'console', sessionId: 'nope', realm: 'r1', sub: 'sub-1' })).toBe(false)
    expect(await ask({ kind: 'console', sessionId: putSingleUse({ node: 'pve1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
    await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { endedAt: new Date() } })
    expect(await ask({ kind: 'console', sessionId: putSingleUse({ vdiSessionId: 's1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
  })

  it('says no for a disabled VdiUser', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'u1' }, data: { disabled: true } })
    expect(await ask({ kind: 'console', sessionId: putSingleUse({ vdiSessionId: 's1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
  })

  it('says no for a user of a disabled realm', async () => {
    await prismaTest.vdiRealm.update({ where: { id: 'r1' }, data: { enabled: false } })
    expect(await ask({ kind: 'console', sessionId: putSingleUse({ vdiSessionId: 's1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
    expect(await ask({ kind: 'spice', sessionId: putMultiUse({ vdiSessionId: 's1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
  })

  it('says no once the realm is detached from the portal, even for a console id issued before', async () => {
    const c = putSingleUse({ vdiSessionId: 's1' })
    const sp = putMultiUse({ vdiSessionId: 's1' })
    await prismaTest.vdiPortalRealm.delete({ where: { portalId_realmId: { portalId: 'portal1', realmId: 'r1' } } })
    expect(await ask({ kind: 'console', sessionId: c, realm: 'r1', sub: 'sub-1' })).toBe(false)
    expect(await ask({ kind: 'spice', sessionId: sp, realm: 'r1', sub: 'sub-1' })).toBe(false)
  })

  it('says no to another portal than the one the session was opened through', async () => {
    const sp = putMultiUse({ vdiSessionId: 's1' })
    expect(await ask({ kind: 'spice', sessionId: sp, realm: 'r1', sub: 'sub-1', portalId: 'portal2' })).toBe(false)
    expect(await ask({ kind: 'spice', sessionId: sp, realm: 'r1', sub: 'sub-1' })).toBe(true)
  })

  it('says no for a disabled portal', async () => {
    await prismaTest.vdiPortal.update({ where: { id: 'portal1' }, data: { enabled: false } })
    expect(await ask({ kind: 'console', sessionId: putSingleUse({ vdiSessionId: 's1' }), realm: 'r1', sub: 'sub-1' })).toBe(false)
  })

  it('rejects a malformed body, or one that names no portal', async () => {
    expect((await POST(req({ kind: 'console', sessionId: 'x', realm: 'r1', sub: 's' }))).status).toBe(400)
    expect((await POST(req({ kind: 'shell', sessionId: 'x', realm: 'r1', sub: 's', portalId: 'portal1' }))).status).toBe(400)
    expect((await POST(req({ kind: 'console' }))).status).toBe(400)
  })
})
