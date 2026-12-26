/**
 * roadmap#285: VDI sessions. Opening one puts the desktop in use; ws-proxy's
 * heartbeat keeps it alive; its end gives the desktop back to its user once
 * no other stream is open on it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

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
    expect(VDI_SESSION_CLOSE_REASONS).not.toContain('host_key_changed')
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
    expect(await endedVdiSessions([a.id, b.id])).toEqual([{ id: a.id, reason: 'disconnected' }])
    expect(await endedVdiSessions([])).toEqual([])
  })
})

it('has the consoles closed of a session that went with its pool: its row can no longer say that it is over', async () => {
  const a = await startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'novnc' })
  await prismaTest.vdiPool.deleteMany({})
  expect(await endedVdiSessions([a.id])).toEqual([{ id: a.id, reason: 'disconnected' }])
})

describe('two changes of the sessions of a desktop at once', () => {
  const start = (protocol: string) => startVdiSession({ desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol })
  const state = async () => (await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state

  /**
   * Runs `during` while another transaction holds the row of the desktop, so
   * that whatever wants to change it waits: `waiting(n)` resolves once n
   * queries do. The changes then go on in the order they came.
   */
  async function whileDesktopIsHeld(during: (waiting: (n: number) => Promise<void>) => Promise<void>) {
    await prismaTest.$transaction(async tx => {
      // A foreign key to the desktop can still be written: only its columns are held.
      const [{ pid }] = await tx.$queryRawUnsafe<{ pid: number }[]>(`SELECT pg_backend_pid() AS pid FROM "${testSchema}"."vdi_desktops" WHERE id = 'd1' FOR NO KEY UPDATE`)
      await during(async n => {
        for (let i = 0; i < 200; i++) {
          const [{ waiters }] = await prismaTest.$queryRaw<{ waiters: number }[]>`
            WITH RECURSIVE w AS (
              SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
              UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid))
            ) SELECT count(*)::int AS waiters FROM w`
          if (waiters >= n) return
          await new Promise(r => setTimeout(r, 10))
        }
        throw new Error(`no ${n} queries waiting for the desktop`)
      })
    }, { timeout: 10_000 })
  }

  it('shows no session to end before its desktop is in use', async () => {
    let started!: ReturnType<typeof start>
    await whileDesktopIsHeld(async waiting => {
      started = start('rdp')
      await waiting(1)
      // What a portal, an admin or the reconciler would find and end at this very moment.
      for (const s of await prismaTest.vdiSession.findMany()) await endVdiSession(s.id, 'closed')
    })
    const { id } = await started
    expect(await state()).toBe('in_use')
    expect(await endVdiSession(id, 'closed')).toBe(true)
    expect(await state()).toBe('assigned')
  })

  it('leaves the desktop in use when a session starts while the last one ends', async () => {
    const first = await start('novnc')
    let changes!: Promise<unknown>[]
    await whileDesktopIsHeld(async waiting => {
      changes = [endVdiSession(first.id, 'closed')]
      await waiting(1)
      changes.push(start('rdp'))
      // The start waits too, or is already done.
      await Promise.race([waiting(2), changes[1]])
    })
    await Promise.all(changes)
    expect(await prismaTest.vdiSession.count({ where: { endedAt: null } })).toBe(1)
    expect(await state()).toBe('in_use')
  })

  it('gives the desktop back when its last two sessions end together', async () => {
    const ids = [(await start('novnc')).id, (await start('spice')).id]
    let ends!: Promise<boolean>[]
    await whileDesktopIsHeld(async waiting => {
      ends = ids.map(id => endVdiSession(id, 'closed'))
      await waiting(1)
    })
    expect(await Promise.all(ends)).toEqual([true, true])
    expect(await state()).toBe('assigned')
  })

  it('ends a session once when two ask for it together, and journals it once', async () => {
    const { id } = await start('novnc')
    auditMock.mockClear()
    expect((await Promise.all([endVdiSession(id, 'closed'), endVdiSession(id, 'replaced')])).sort()).toEqual([false, true])
    expect(auditMock).toHaveBeenCalledTimes(1)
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

