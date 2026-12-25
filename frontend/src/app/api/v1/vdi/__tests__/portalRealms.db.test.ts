/**
 * roadmap#285: the realms a portal serves. The portal routes attach and detach
 * them; detaching ends the sessions the portal holds for the realm, and closes
 * their consoles through the real stream tracker of ws-proxy.
 */
import { generateKeyPairSync } from 'node:crypto'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async (_: any) => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  return { ...real, requireVdiManage: async () => ({ denied: null, user: access.user }) }
})

const portals = await import('../portals/route')
const onePortal = await import('../portals/[portalId]/route')
const realms = await import('../realms/route')
const oneRealm = await import('../realms/[realmId]/route')
const sessionState = await import('@/lib/vdi/sessionState')

const { createVdiTracker } = createRequire(import.meta.url)('../../../../../../ws-proxy.js')
const STREAMS = Symbol.for('proxcenter.vdi.streams')
const wsProxyRegistry = (globalThis as any)[STREAMS]

const spki = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
const portalBody = { name: 'hq', publicKey: spki, allowedCidrs: ['10.0.0.0/24'] }

const patch = (body: Record<string, unknown>, portalId = 'pa') => callRoute(onePortal.PATCH as any, { method: 'PATCH', params: { portalId }, body })
const links = async (portalId = 'pa') => (await prismaTest.vdiPortalRealm.findMany({ where: { portalId }, orderBy: { realmId: 'asc' } })).map(l => l.realmId)
const link = (portalId: string, realmId: string) => prismaTest.vdiPortalRealm.create({ data: { portalId, realmId } })
const auditOf = (action: string) => auditMock.mock.calls.map(c => c[0]).filter(e => e.action === action)
const session = (id: string) => prismaTest.vdiSession.findUniqueOrThrow({ where: { id } })

let closedStreams: { id: string; code: number }[]

beforeEach(async () => {
  auditMock.mockReset().mockResolvedValue('a')
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
  await prismaTest.vdiPortal.createMany({ data: ['pa', 'pb'].map(id => ({ id, name: `portal-${id}`, publicKey: spki, allowedCidrs: ['10.0.0.0/24'] })) })
  closedStreams = []
  ;(globalThis as any)[STREAMS] = createVdiTracker({ heartbeatMs: 0, post: async () => null })
})

afterEach(() => {
  ;(globalThis as any)[STREAMS] = wsProxyRegistry
})

describe('realms of a portal', () => {
  it('pairs a portal with its realms, of any tenant, duplicates ignored', async () => {
    const res = await callRoute(portals.POST as any, { body: { ...portalBody, realmIds: ['r-msp', 'r-default', 'r-msp'] } })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data.realms).toEqual([{ id: 'r-default', name: 'corp' }, { id: 'r-msp', name: 'msp-idp' }])
    expect(await links(data.id)).toEqual(['r-default', 'r-msp'])
    expect(auditOf('vdi.portal.create')[0].details.realms).toEqual(data.realms)
  })

  it('pairs a portal with no realm by default', async () => {
    const { data } = await (await callRoute(portals.POST as any, { body: portalBody })).json()
    expect(data.realms).toEqual([])
    expect(await links(data.id)).toEqual([])
  })

  it('refuses an unknown realm with 400 realm_not_found and changes nothing', async () => {
    const created = await callRoute(portals.POST as any, { body: { ...portalBody, realmIds: ['r-default', 'nope'] } })
    expect(created.status).toBe(400)
    expect(await created.json()).toEqual({ error: 'realm_not_found' })
    expect(await prismaTest.vdiPortal.count()).toBe(2)
    await link('pa', 'r-default')
    const patched = await patch({ name: 'renamed', realmIds: ['nope'] })
    expect(patched.status).toBe(400)
    expect(await patched.json()).toEqual({ error: 'realm_not_found' })
    expect(await prismaTest.vdiPortal.findUnique({ where: { id: 'pa' } })).toMatchObject({ name: 'portal-pa' })
    expect(await links()).toEqual(['r-default'])
  })

  it('changes the realms with the fields, and journals those added and removed', async () => {
    await link('pa', 'r-default')
    await link('pb', 'r-default')
    const res = await patch({ name: 'renamed', realmIds: ['r-msp', 'r-msp'] })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ name: 'renamed', realms: [{ id: 'r-msp', name: 'msp-idp' }] })
    expect(await links()).toEqual(['r-msp'])
    expect(await links('pb')).toEqual(['r-default'])
    expect(auditOf('vdi.portal.update')[0].details).toEqual({
      changes: { name: 'renamed' }, realmsAdded: [{ id: 'r-msp', name: 'msp-idp' }], realmsRemoved: [{ id: 'r-default', name: 'corp' }],
    })
  })

  it('keeps the links and the name when one of the two cannot be written', async () => {
    await link('pa', 'r-default')
    const res = await patch({ name: 'portal-pb', realmIds: [] })
    expect(res.status).toBe(409)
    expect(await links()).toEqual(['r-default'])
  })

  it('leaves the realms alone when the change does not mention them, detaches all on an empty list', async () => {
    await link('pa', 'r-default')
    expect((await (await patch({ enabled: false })).json()).data.realms).toEqual([{ id: 'r-default', name: 'corp' }])
    expect(auditOf('vdi.portal.update')[0].details).toEqual({ changes: { enabled: false } })
    expect((await (await patch({ realmIds: [] })).json()).data.realms).toEqual([])
    expect(await links()).toEqual([])
  })

  it('lists each portal with its realms', async () => {
    await link('pa', 'r-default')
    const { data } = await (await callRoute(portals.GET as any)).json()
    expect(data.map((p: any) => [p.id, p.realms])).toEqual([['pa', [{ id: 'r-default', name: 'corp' }]], ['pb', []]])
  })
})

describe('detaching a realm ends its sessions on that portal', () => {
  /** An open session with the sockets of its console (none for rdp: the portal relays it). */
  async function open(id: string, vmid: number, user: string, portalId: string, protocol: string, sockets: number) {
    await desktop(`d-${id}`, vmid, 'in_use', { assignedVdiUserId: user })
    await prismaTest.vdiSession.create({ data: { id, desktopId: `d-${id}`, vdiUserId: user, portalId, protocol } })
    for (let i = 0; i < sockets; i++) (globalThis as any)[STREAMS].open(id, (code: number) => closedStreams.push({ id, code }))
  }

  beforeEach(async () => {
    await pool({ protocols: ['novnc', 'spice', 'rdp'] })
    for (const p of ['pa', 'pb']) for (const r of ['r-default', 'r-msp']) await link(p, r)
    await open('novnc', 28601, 'alice', 'pa', 'novnc', 1)
    await open('spice', 28602, 'alice', 'pa', 'spice', 3)
    await open('rdp', 28603, 'bob', 'pa', 'rdp', 0)
    await open('other-realm', 28604, 'mspuser', 'pa', 'novnc', 1)
    await open('other-portal', 28605, 'alice', 'pb', 'novnc', 1)
  })

  it('ends the noVNC, SPICE and relayed (RDP) sessions of the realm, not those of another realm or portal', async () => {
    expect((await patch({ realmIds: ['r-msp'] })).status).toBe(200)
    for (const id of ['novnc', 'spice', 'rdp']) {
      const s = await session(id)
      expect(s.closeReason, id).toBe('disconnected')
      expect(s.endedAt, id).not.toBeNull()
      expect(await prismaTest.vdiDesktop.findUnique({ where: { id: `d-${id}` } })).toMatchObject({ state: 'assigned', assignedVdiUserId: s.vdiUserId })
    }
    for (const id of ['other-realm', 'other-portal']) expect((await session(id)).endedAt, id).toBeNull()
    expect(closedStreams).toEqual([{ id: 'novnc', code: 4409 }, ...Array(3).fill({ id: 'spice', code: 4409 })])
    const ends = auditOf('vdi.session.end')
    expect(ends).toHaveLength(3)
    for (const e of ends) expect(e.details).toMatchObject({ reason: 'disconnected', by: 'admin', cause: 'realm_detached' })
  })

  it('journals the change of realms before it ends the first session', async () => {
    await patch({ realmIds: ['r-msp'] })
    expect(auditMock.mock.calls.map(c => c[0].action)).toEqual(['vdi.portal.update', ...Array(3).fill('vdi.session.end')])
  })

  it('ends the sessions even when the change cannot be journaled', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    auditMock.mockRejectedValueOnce(new Error('audit down'))
    expect((await patch({ realmIds: ['r-msp'] })).status).toBe(200)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('vdi.portal.update'))
    log.mockRestore()
    expect((await session('novnc')).closeReason).toBe('disconnected')
  })

  it('removes the link before it ends the first session', async () => {
    const seen: string[][] = []
    auditMock.mockImplementation(async (e: any) => { if (e.action === 'vdi.session.end') seen.push(await links()); return 'a' })
    await patch({ realmIds: ['r-msp'] })
    expect(seen).toEqual([['r-msp'], ['r-msp'], ['r-msp']])
  })

  it('ends nothing when no realm is detached', async () => {
    await patch({ name: 'renamed' })
    await patch({ realmIds: ['r-msp', 'r-default'] })
    expect(await prismaTest.vdiSession.count({ where: { endedAt: null } })).toBe(5)
    expect(closedStreams).toEqual([])
  })

  it('ends at the next change the sessions a failed detach left open', async () => {
    const spy = vi.spyOn(prismaTest.vdiSession, 'findMany').mockRejectedValueOnce(new Error('database gone'))
    await expect(patch({ realmIds: ['r-msp'] })).rejects.toThrow('database gone')
    spy.mockRestore()
    expect(await links()).toEqual(['r-msp'])
    // The second change finds nothing to remove: this row is the only trace of the detach.
    expect(auditOf('vdi.portal.update').map(e => e.details.realmsRemoved)).toEqual([[{ id: 'r-default', name: 'corp' }]])
    expect((await patch({ realmIds: ['r-msp'] })).status).toBe(200)
    expect((await session('novnc')).closeReason).toBe('disconnected')
    expect((await session('other-realm')).endedAt).toBeNull()
  })

  it('closes the console and goes on when a session cannot be written as ended', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const spy = vi.spyOn(sessionState, 'endSessionRow').mockRejectedValueOnce(new Error('database gone'))
    expect((await patch({ realmIds: ['r-msp'] })).status).toBe(200)
    spy.mockRestore()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
    expect(new Set(closedStreams.map(c => c.id))).toEqual(new Set(['novnc', 'spice']))
    expect(await prismaTest.vdiSession.count({ where: { closeReason: 'disconnected' } })).toBe(2)
  })
})

describe('portals of a realm', () => {
  beforeEach(async () => {
    await link('pa', 'r-msp')
    await link('pb', 'r-msp')
  })

  it('counts and names them for the provider', async () => {
    const [realm] = (await (await callRoute(realms.GET as any, { searchParams: { tenantId: 'msp' } })).json()).data
    expect(realm).toMatchObject({ id: 'r-msp', portalCount: 2, portals: [{ id: 'pa', name: 'portal-pa' }, { id: 'pb', name: 'portal-pb' }] })
    const patched = await (await callRoute(oneRealm.PATCH as any, { params: { realmId: 'r-msp' }, body: { name: 'idp2' } })).json()
    expect(patched.data).toMatchObject({ name: 'idp2', userCount: 1, portalCount: 2, portals: realm.portals })
    const created = await (await callRoute(realms.POST as any, { body: { name: 'new', kind: 'oidc' } })).json()
    expect(created.data).toMatchObject({ userCount: 0, portalCount: 0, portals: [] })
  })

  it('gives a tenant the count only, never a name', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const answers = [
      (await (await callRoute(realms.GET as any)).json()).data[0],
      (await (await callRoute(oneRealm.PATCH as any, { params: { realmId: 'r-msp' }, body: { name: 'idp2' } })).json()).data,
    ]
    for (const realm of answers) {
      expect(realm.portalCount).toBe(2)
      expect(realm).not.toHaveProperty('portals')
      expect(JSON.stringify(realm)).not.toMatch(/portal-p|"p[ab]"/)
    }
    const created = await (await callRoute(realms.POST as any, { body: { name: 'new', kind: 'oidc' } })).json()
    expect(created.data.portalCount).toBe(0)
    expect(created.data).not.toHaveProperty('portals')
  })
})
