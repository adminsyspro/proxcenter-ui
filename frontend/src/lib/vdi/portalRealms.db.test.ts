/**
 * roadmap#285: a console ticket is traded for the PVE credentials by ws-proxy,
 * whichever listener the browser came through. A VDI ticket is only good while
 * its session is open and its portal still serves the realm of its user.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { vdiTicketStands } = await import('./portalRealms')

beforeEach(async () => {
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
  await prismaTest.vdiPortal.createMany({ data: ['pa', 'pb'].map(id => ({ id, name: id, publicKey: 'k' })) })
  await prismaTest.vdiPortalRealm.createMany({ data: [{ portalId: 'pa', realmId: 'r-default' }, { portalId: 'pa', realmId: 'r-msp' }, { portalId: 'pb', realmId: 'r-default' }] })
  await pool()
  await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
  await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', portalId: 'pa', protocol: 'spice' } })
})

describe('vdiTicketStands', () => {
  it('is true for an open session whose portal serves the realm', async () => {
    expect(await vdiTicketStands('s1')).toBe(true)
  })

  it('is false once the session ended', async () => {
    await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { endedAt: new Date() } })
    expect(await vdiTicketStands('s1')).toBe(false)
  })

  it('is false once the realm is detached, even with the session still open and another portal serving it', async () => {
    await prismaTest.vdiPortalRealm.delete({ where: { portalId_realmId: { portalId: 'pa', realmId: 'r-default' } } })
    expect(await vdiTicketStands('s1')).toBe(false)
  })

  it.each([
    ['the user is disabled', () => prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { disabled: true } })],
    ['its realm is disabled', () => prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { enabled: false } })],
    ['the portal is disabled', () => prismaTest.vdiPortal.update({ where: { id: 'pa' }, data: { enabled: false } })],
  ])('is false once %s', async (_name, change) => {
    await change()
    expect(await vdiTicketStands('s1')).toBe(false)
  })

  it('is false for an unknown session, or one opened through no portal', async () => {
    expect(await vdiTicketStands('nope')).toBe(false)
    await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { portalId: null } })
    expect(await vdiTicketStands('s1')).toBe(false)
  })
})
