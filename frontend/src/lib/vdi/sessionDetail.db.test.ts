/**
 * Admin VDI: the detail of one session (tenant scope, timeline, browser).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'
import { desktop, guests, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests }))

const { parseUserAgent: browserFromUserAgent } = await import('./userAgent')
const { loadSessionDetail } = await import('./sessionDetail')

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const DEFAULT = { id: 'admin', tenantId: 'default' }

function row(id: string, action: string, at: string, details: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return prismaTest.auditLog.create({
    data: { id, tenantId: 'default', timestamp: new Date(at), action, category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', details, ...over } as any,
  })
}

beforeEach(async () => {
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
  await prismaTest.auditLog.deleteMany({ where: { category: 'vdi' } })
  await pool()
  await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
  guests.set(28601, { node: 'pve1', status: 'running', template: false, type: 'qemu', pool: null })
  await prismaTest.vdiPortal.create({ data: { id: 'pt1', name: 'hq', publicKey: 'k', lastVersion: 'v1.2.0' } })
  await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', portalId: 'pt1', protocol: 'spice', startedAt: new Date('2026-12-01T10:00:00Z'), endedAt: new Date('2026-12-01T10:00:12Z'), closeReason: 'replaced', clientIp: null } })
})

describe('browserFromUserAgent', () => {
  it.each([
    [CHROME_WIN, 'Chrome 131 on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15', 'Safari 17 on macOS'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0', 'Firefox 121 on Linux'],
    [CHROME_WIN.replace('Chrome/131.0.0.0', 'Chrome/120.0.0.0') + ' Edg/120.0.2210.91', 'Edge 120 on Windows'],
  ])('reads %#', (ua, expected) => {
    const r = browserFromUserAgent(ua)
    expect(`${r?.name} ${r?.version} on ${r?.os}`).toBe(expected)
  })

  it('is null when unknown', () => {
    expect(browserFromUserAgent(null)).toBeNull()
    expect(browserFromUserAgent('curl/8.0')).toBeNull()
  })

  it('reads only the first 512 characters of the agent', () => {
    expect(browserFromUserAgent('x'.repeat(600) + ' Chrome/131.0.0.0')).toBeNull()
    expect(browserFromUserAgent(CHROME_WIN + ' '.repeat(700))?.name).toBe('Chrome')
  })
})

describe('loadSessionDetail', () => {
  it('shows the node the inventory says, the recorded one when the guest is unknown', async () => {
    guests.set(28601, { node: 'pve2', status: 'running', template: false, type: 'qemu', pool: null })
    expect((await loadSessionDetail(DEFAULT, 's1'))!.desktop.node).toBe('pve2')
    guests.delete(28601)
    expect((await loadSessionDetail(DEFAULT, 's1'))!.desktop.node).toBe('pve1')
  })

  it('returns the session, desktop, user, client and an ordered timeline by sessionId', async () => {
    await row('a2', 'vdi.session.end', '2026-12-01T10:00:12Z', { sessionId: 's1', reason: 'replaced' })
    await row('a1', 'vdi.session.start', '2026-12-01T10:00:00Z', { sessionId: 's1', protocol: 'spice' }, { ipAddress: '10.8.0.7', userAgent: CHROME_WIN })
    await row('a3', 'vdi.session.start', '2026-12-01T10:00:01Z', { sessionId: 'other' })
    const d = await loadSessionDetail(DEFAULT, 's1')
    expect(d).not.toBeNull()
    expect(d!.session).toMatchObject({ id: 's1', closeReason: 'replaced', durationSeconds: 12, protocol: 'spice', desktopName: 'vdi-sales-1' })
    expect(d!.desktop).toEqual({ id: 'd1', name: 'vdi-sales-1', vmid: 28601, node: 'pve1', poolId: 'p1', poolName: 'sales', power: 'running' })
    expect(d!.user).toEqual({ email: 'alice@x.test', displayName: 'ALICE', realmName: 'corp', realmKind: 'ldap' })
    expect(d!.portal).toEqual({ name: 'hq', version: 'v1.2.0' })
    expect(d!.client).toEqual({ ip: '10.8.0.7', userAgent: CHROME_WIN, browser: 'Chrome 131 on Windows' })
    expect(d!.timeline.map(e => e.action)).toEqual(['vdi.session.start', 'vdi.session.end'])
  })

  it('shows the server, the pool and the applications of a session on a server of applications, and when each was opened', async () => {
    await pool({ id: 'pa', name: 'office', type: 'apps' })
    await prismaTest.vdiDesktop.create({ data: { id: 'srv', poolId: 'pa', vmid: 28650, node: 'pve1', name: 'srv-app-1', state: 'ready' } })
    await prismaTest.vdiSession.create({ data: { id: 'sa', desktopId: 'srv', vdiUserId: 'alice', portalId: 'pt1', protocol: 'rdp', apps: ['Calc', 'Paint'] } })
    await row('p1', 'vdi.session.start', '2026-12-01T10:00:00Z', { sessionId: 'sa' }, { resourceId: 'srv' })
    await row('p2', 'vdi.app.launch', '2026-12-01T10:05:00Z', { sessionId: 'sa' }, { resourceType: 'vdi_app', resourceId: 'a2' })
    await row('p3', 'vdi.app.update', '2026-12-01T10:06:00Z', { sessionId: 'sa' }, { resourceType: 'vdi_app', resourceId: 'a2' })
    const d = await loadSessionDetail(DEFAULT, 'sa')
    expect(d!.session).toMatchObject({ desktopName: 'srv-app-1', poolName: 'office', poolType: 'apps', apps: ['Calc', 'Paint'] })
    expect(d!.timeline.map(e => e.label)).toEqual(['Session opened', 'Application opened'])
    expect((await loadSessionDetail(DEFAULT, 's1'))!.session).toMatchObject({ poolType: 'persistent', apps: [] })
  })

  it('gives the name of somebody the directory has no email for', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: '' } })
    const d = await loadSessionDetail(DEFAULT, 's1')
    expect(d!.user).toMatchObject({ email: '', displayName: 'ALICE' })
    expect(d!.session).toMatchObject({ vdiUserEmail: '', vdiUserName: 'ALICE' })
  })

  it('shows the refused address of a session the portal relays', async () => {
    await row('r1', 'vdi.session.start', '2026-12-01T10:00:00Z', { sessionId: 's1', protocol: 'rdp', vdiUserId: 'alice' })
    await row('r2', 'vdi.session.end', '2026-12-01T10:00:12Z', { sessionId: 's1', reason: 'unreachable', vdiUserId: 'alice' })
    await row('r3', 'vdi.desktop.address_refused', '2026-12-01T10:00:13Z', { sessionId: 's1', desktopId: 'd1', poolId: 'p1', addresses: ['192.168.1.5'], networks: ['10.0.20.0/24'], vdiUserId: 'alice' })
    const d = await loadSessionDetail(DEFAULT, 's1')
    expect(d!.timeline.map(e => e.label)).toEqual(['Session opened', 'Session ended', 'Desktop address refused'])
  })

  it('falls back to the same desktop and user within the session window', async () => {
    await row('b1', 'vdi.session.start', '2026-12-01T10:00:00Z', {}, { })
    await prismaTest.auditLog.update({ where: { id: 'b1' }, data: { details: { vdiUserId: 'alice' } } })
    await row('b2', 'vdi.session.end', '2026-12-01T10:00:12Z', { vdiUserId: 'alice' })
    await row('b3', 'vdi.session.end', '2026-12-01T10:00:12Z', { vdiUserId: 'bob' })
    await row('b4', 'vdi.session.end', '2026-12-01T11:00:00Z', { vdiUserId: 'alice' })
    const d = await loadSessionDetail(DEFAULT, 's1')
    expect(d!.timeline.map(e => e.at)).toHaveLength(2)
  })

  it('keeps the timeline to the tenant and to 50 rows', async () => {
    await row('t0', 'vdi.session.start', '2026-12-01T10:00:00Z', { sessionId: 's1' }, { tenantId: 'msp' })
    for (let i = 0; i < 60; i++) await row(`m${i}`, 'vdi.desktop.assign', new Date(Date.UTC(2026, 11, 1, 10, 0, 1 + (i % 10))).toISOString(), { sessionId: 's1' })
    const d = await loadSessionDetail(DEFAULT, 's1')
    expect(d!.timeline).toHaveLength(50)
    expect(d!.timeline.some(e => e.action === 'vdi.session.start')).toBe(false)
  })

  it('is null for a session of another tenant and has no portal outside the provider', async () => {
    expect(await loadSessionDetail({ id: 'x', tenantId: 'msp' }, 's1')).toBeNull()
    expect(await loadSessionDetail(DEFAULT, 'missing')).toBeNull()
    await pool({ id: 'pm', tenantId: 'msp', name: 'msp-pool' })
    await prismaTest.vdiDesktop.create({ data: { id: 'dm', poolId: 'pm', vmid: 28701, node: 'pve1', name: 'm1', state: 'in_use', assignedVdiUserId: 'mspuser' } })
    await prismaTest.vdiSession.create({ data: { id: 'sm', desktopId: 'dm', vdiUserId: 'mspuser', portalId: 'pt1', protocol: 'spice' } })
    const d = await loadSessionDetail({ id: 'x', tenantId: 'msp' }, 'sm')
    expect(d!.portal).toBeNull()
    expect(d!.session.id).toBe('sm')
  })
})
