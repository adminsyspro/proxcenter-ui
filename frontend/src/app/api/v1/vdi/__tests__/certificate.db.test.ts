/**
 * roadmap#285: an admin reads the certificate a desktop shows now, and accepts
 * it in the place of the one stored when the desktop was prepared.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, guests, pool, resetVdi } from './vdiFixtures'

const m = vi.hoisted(() => ({
  audit: vi.fn<(...a: any[]) => Promise<string>>(async () => 'a'),
  explicit: vi.fn(),
  pve: vi.fn<(...a: any[]) => Promise<any>>(),
  identity: vi.fn<(...a: any[]) => Promise<any>>(),
  linuxIdentity: vi.fn<(...a: any[]) => Promise<any>>(),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: m.audit }))
vi.mock('@/lib/audit/scope', () => ({ markAuditExplicit: m.explicit }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pve }))
vi.mock('@/lib/vdi/windowsGuest', () => ({ readIdentity: m.identity }))
vi.mock('@/lib/vdi/linuxGuest', async io => ({ ...(await io<typeof import('@/lib/vdi/linuxGuest')>()), linuxIdentity: m.linuxIdentity }))

const route = await import('../pools/[poolId]/desktops/[desktopId]/certificate/route')

const print = (pair: string) => `sha256:${`${pair}:`.repeat(31)}${pair}`
const [OLD, NEW, THIRD] = ['aa', 'bb', 'cc'].map(print)
const shows = (certFingerprint: string) => ({ status: 'ok', computerName: 'VDI-SALES-1', machineSid: 'S-1-5-21-1-2-3', certFingerprint, rdpListening: true })
const call = async (body: any, params = { poolId: 'p1', desktopId: 'd1' }) => {
  const res = await callRoute(route.POST as any, { params, body })
  return [res.status, await res.json()]
}
const stored = async () => (await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })).rdpCertFingerprint

beforeEach(async () => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.pve.mockReset().mockResolvedValue({ name: 'vdi-sales-1', status: 'running' })
  m.identity.mockReset().mockResolvedValue(shows(NEW))
  await resetVdi()
  await pool({ protocols: ['rdp'], desktopNetworks: ['10.42.0.0/24'] })
  await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice', rdpCertFingerprint: OLD, machineSid: 'S-1-5-21-1-2-3', windowsAccount: 'alice', windowsPasswordEnc: 'enc' })
})

describe('POST .../desktops/{desktopId}/certificate', () => {
  it('read answers both fingerprints, changes nothing, journals nothing', async () => {
    expect(await call({ action: 'read' })).toEqual([200, { data: { current: OLD, seen: NEW } }])
    expect(await stored()).toBe(OLD)
    expect(m.audit).not.toHaveBeenCalled()
    // Else withAudit would write that a certificate was accepted.
    expect(m.explicit).toHaveBeenCalled()
  })

  it('accept stores what the admin saw, and journals both', async () => {
    expect(await call({ action: 'accept', seen: NEW })).toEqual([200, { data: { current: NEW, seen: NEW } }])
    expect(await stored()).toBe(NEW)
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.desktop.certificate_accept', resourceId: 'd1', details: { poolId: 'p1', vmid: 28601, before: OLD, after: NEW } }))
  })

  it('asks a Linux desktop with the script of Linux, and a Windows one with its own', async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: '0123456789abcdef0123456789abcdef' } })
    m.linuxIdentity.mockResolvedValue({ ...shows(NEW), machineSid: '0123456789abcdef0123456789abcdef' })
    expect(await call({ action: 'read' })).toEqual([200, { data: { current: OLD, seen: NEW } }])
    expect(await call({ action: 'accept', seen: NEW })).toEqual([200, { data: { current: NEW, seen: NEW } }])
    expect(m.linuxIdentity).toHaveBeenCalledTimes(2)
    expect(m.identity).not.toHaveBeenCalled()
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: 'S-1-5-21-1-2-3' } })
    await call({ action: 'read' })
    expect(m.linuxIdentity).toHaveBeenCalledTimes(2)
    expect(m.identity).toHaveBeenCalledTimes(1)
  })

  it('does the same for a server of applications, whose certificate is renewed too', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'apps' } })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null, windowsAccount: null, windowsPasswordEnc: null, maintenanceAt: new Date() } })
    expect(await call({ action: 'read' })).toEqual([200, { data: { current: OLD, seen: NEW } }])
    expect(await call({ action: 'accept', seen: NEW })).toEqual([200, { data: { current: NEW, seen: NEW } }])
    expect(await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })).toMatchObject({ rdpCertFingerprint: NEW, state: 'ready', maintenanceAt: expect.any(Date) })
  })

  it('refuses to accept what the desktop no longer shows, or over a certificate stored meanwhile', async () => {
    m.identity.mockResolvedValueOnce(shows(THIRD))
    expect(await call({ action: 'accept', seen: NEW })).toEqual([409, { error: 'certificate_changed' }])
    m.identity.mockImplementationOnce(async () => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { rdpCertFingerprint: THIRD } })
      return shows(NEW)
    })
    expect(await call({ action: 'accept', seen: NEW })).toEqual([409, { error: 'certificate_changed' }])
    expect(await stored()).toBe(THIRD)
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('never makes a desktop that was not prepared look prepared', async () => {
    for (const data of [{ rdpCertFingerprint: null }, { rdpCertFingerprint: OLD, machineSid: null }, { machineSid: 'S-1-5-21-1-2-3', state: 'provisioning', prepStep: 'stop' }]) {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data })
      for (const body of [{ action: 'read' }, { action: 'accept', seen: NEW }]) expect(await call(body)).toEqual([409, { error: 'desktop_not_prepared' }])
    }
    expect(m.identity).not.toHaveBeenCalled()
  })

  it('says why it cannot read: another VM, off, no answer', async () => {
    m.pve.mockResolvedValueOnce({ name: 'other', status: 'running' })
    expect(await call({ action: 'read' })).toEqual([409, { error: 'vm_missing' }])
    m.pve.mockResolvedValueOnce({ name: 'vdi-sales-1', status: 'stopped' })
    expect(await call({ action: 'read' })).toEqual([409, { error: 'desktop_off' }])
    m.pve.mockRejectedValueOnce(new Error('PVE timeout'))
    expect(await call({ action: 'read' })).toEqual([409, { error: 'agent_unavailable' }])
    expect(m.identity).not.toHaveBeenCalled()
    m.identity.mockResolvedValueOnce({ status: 'pending', detail: 'served_certificate: not_the_bound_one' })
    expect(await call({ action: 'accept', seen: NEW })).toEqual([409, { error: 'agent_unavailable' }])
    m.identity.mockRejectedValueOnce(new Error('PVE 500'))
    expect(await call({ action: 'read' })).toEqual([409, { error: 'agent_unavailable' }])
    expect(await stored()).toBe(OLD)
  })

  it('refuses a malformed body, the desktop of another pool or tenant, and what the guard refuses', async () => {
    for (const body of [{}, { action: 'accept' }, { action: 'accept', seen: 'sha256:aa' }, { action: 'renew' }]) expect((await call(body))[0]).toBe(400)
    expect(await call({ action: 'read' }, { poolId: 'p1', desktopId: 'nope' })).toEqual([404, { error: 'not_found' }])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect(await call({ action: 'read' })).toEqual([404, { error: 'not_found' }])
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await call({ action: 'read' }))[0]).toBe(403)
    expect(m.pve).not.toHaveBeenCalled()
  })
})
