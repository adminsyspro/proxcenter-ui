/**
 * roadmap#285: VDI sessions. Opening one puts the desktop in use; ws-proxy's
 * heartbeat keeps it alive; its end gives the desktop back to its user once
 * no other stream is open on it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

const auditMock = vi.hoisted(() => vi.fn(async () => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))

const { endedVdiSessions, endVdiSession, heartbeatVdiSessions, startVdiSession, VDI_SESSION_CLOSE_REASONS } = await import('./sessions')

const T0 = new Date('2026-12-01T10:00:00Z')

beforeEach(async () => {
  auditMock.mockClear()
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'u1', email: 'u1@x' } })
  await prismaTest.vdiPool.create({ data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'p', templateVmid: 28600, templateNode: 'pve1', namePattern: 'v-{n}', minSize: 1, maxSize: 1, spareCount: 0 } })
  await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'v-1', state: 'assigned', assignedVdiUserId: 'u1' } })
})

describe('VDI sessions', () => {
  it('puts the desktop in use and journals the start', async () => {
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc', clientIp: '10.0.0.5' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: s.id } })).toMatchObject({ vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc', clientIp: '10.0.0.5', endedAt: null })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('in_use')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.session.start', category: 'vdi', resourceId: 'd1', details: expect.objectContaining({ vdiUserId: 'u1', portalId: 'portal1' }) }))
  })

  it('refreshes lastSeenAt of open sessions only', async () => {
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'spice' })
    await prismaTest.vdiSession.update({ where: { id: s.id }, data: { lastSeenAt: T0 } })
    expect(await heartbeatVdiSessions([s.id, 'unknown'])).toBe(1)
    expect((await prismaTest.vdiSession.findUnique({ where: { id: s.id } }))!.lastSeenAt.getTime()).toBeGreaterThan(T0.getTime())
  })

  it('gives the desktop back once its last stream ended, once', async () => {
    const a = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'novnc' })
    const b = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'spice' })
    await endVdiSession(a.id, 'closed')
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('in_use')
    await endVdiSession(b.id, 'closed')
    const d = await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })
    expect(d?.state).toBe('assigned')
    expect(d?.lastSessionEndAt).not.toBeNull()
    expect(await prismaTest.vdiSession.findUnique({ where: { id: b.id } })).toMatchObject({ closeReason: 'closed' })
    auditMock.mockClear()
    expect(await endVdiSession(b.id, 'closed')).toBe(false)
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('ends with the reasons of one console per desktop', async () => {
    expect(VDI_SESSION_CLOSE_REASONS).toEqual(expect.arrayContaining(['closed', 'upstream_error', 'lost', 'disconnected', 'replaced']))
    const a = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc' })
    expect(await endVdiSession(a.id, 'replaced')).toBe(true)
    // ws-proxy reports the end of the stream it then closes: the first reason stays.
    expect(await endVdiSession(a.id, 'closed')).toBe(false)
    expect((await prismaTest.vdiSession.findUnique({ where: { id: a.id } }))?.closeReason).toBe('replaced')
  })

  it('lists which of the reported sessions are already ended', async () => {
    const a = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'novnc' })
    const b = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'spice' })
    await endVdiSession(a.id, 'disconnected')
    expect(await endedVdiSessions([a.id, b.id, 'unknown'])).toEqual([{ id: a.id, reason: 'disconnected' }])
    expect(await endedVdiSessions([])).toEqual([])
  })
})

describe('VDI session audits done for a portal carry the actor (VdiUser)', () => {
  it('logs an audit row it could not write, and still changes the session', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    auditMock.mockRejectedValueOnce(new Error('db down') as never)
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: s.id } })).toMatchObject({ endedAt: null })
    expect(log).toHaveBeenCalledWith('[vdi] audit vdi.session.start of desktop d1 not written: db down')
    log.mockRestore()
  })

  const call = { portalId: 'portal1', ip: '203.0.113.7', ua: 'Mozilla/5.0', usr: { realm: 'r1', sub: 'u1' } }
  const actorOf = async () => ({ call, vdiUser: await prismaTest.vdiUser.findUniqueOrThrow({ where: { id: 'u1' } }) })
  const actorFields = { userEmail: 'u1@x', ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0', source: 'vdi-portal', tenantId: 'default' }

  it('journals the start once, as the portal user of the call', async () => {
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc', clientIp: '203.0.113.7' }, await actorOf())
    expect(auditMock).toHaveBeenCalledTimes(1)
    const entry = (auditMock.mock.calls[0] as any[])[0]
    expect(entry).toMatchObject({ action: 'vdi.session.start', category: 'vdi', resourceId: 'd1', ...actorFields })
    expect(entry.userId).toBeUndefined()
    expect(entry.details).toMatchObject({ sessionId: s.id, vdiUserId: 'u1', portalId: 'portal1', realmId: 'r1', protocol: 'novnc' })
  })

  it('journals an end asked by a portal call once, as the portal user of the call', async () => {
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'novnc' })
    auditMock.mockClear()
    await endVdiSession(s.id, 'replaced', { ...(await actorOf()), call: { ...call, portalId: 'portal2', ip: '198.51.100.24' } })
    expect(auditMock).toHaveBeenCalledTimes(1)
    const entry = (auditMock.mock.calls[0] as any[])[0]
    expect(entry).toMatchObject({ action: 'vdi.session.end', ...actorFields, ipAddress: '198.51.100.24' })
    expect(entry.details).toMatchObject({ sessionId: s.id, reason: 'replaced', vdiUserId: 'u1', portalId: 'portal2', realmId: 'r1' })
  })

  it('journals the end ws-proxy reports as the VdiUser of the session, from the address it connected from', async () => {
    const s = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: 'portal1', protocol: 'spice', clientIp: '203.0.113.7' })
    auditMock.mockClear()
    await endVdiSession(s.id, 'closed')
    const entry = (auditMock.mock.calls[0] as any[])[0]
    expect(entry).toMatchObject({ action: 'vdi.session.end', userEmail: 'u1@x', ipAddress: '203.0.113.7', source: 'vdi-portal' })
    expect(entry.details).toMatchObject({ sessionId: s.id, reason: 'closed', vdiUserId: 'u1', portalId: 'portal1', realmId: 'r1' })
  })
})

