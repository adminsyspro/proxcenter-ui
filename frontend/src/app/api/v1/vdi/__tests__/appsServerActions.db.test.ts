/**
 * roadmap#285: what an administrator does to the servers of a pool of
 * applications: maintenance, recreate, delete, sign one person out. Proxmox and
 * Windows are faked, the wrapper that writes the missing audit rows is the real one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, guests, NOW, pool, resetVdi } from './vdiFixtures'

const m = vi.hoisted(() => ({
  audit: vi.fn<(...a: any[]) => Promise<string>>(),
  conn: vi.fn<(...a: any[]) => Promise<any>>(),
  pve: vi.fn<(...a: any[]) => Promise<any>>(),
  read: vi.fn<(...a: any[]) => Promise<any>>(),
  occupied: vi.fn<(...a: any[]) => Promise<any>>(),
  close: vi.fn<(...a: any[]) => Promise<any>>(),
  live: vi.fn<(...a: any[]) => Promise<any>>(),
  inventory: vi.fn<(...a: any[]) => Promise<any>>(),
  logoffLoaded: false,
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: m.audit }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: m.inventory, guestOnPve: m.live, withoutVm: async () => [] }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: m.conn }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pve }))
vi.mock('@/lib/vdi/windowsGuest', async io => ({ ...(await io<typeof import('@/lib/vdi/windowsGuest')>()), readServer: m.read, serverOccupied: m.occupied, closeServerSession: m.close }))
vi.mock('@/lib/vdi/logoff', () => { m.logoffLoaded = true; return {} })

const { markAuditExplicit } = await import('@/lib/audit/scope')
const { _agentTurns, inAgentTurn } = await import('@/lib/vdi/agentTurns')
const desktops = await import('../pools/[poolId]/desktops/route')
const sessions = await import('../pools/[poolId]/desktops/[desktopId]/sessions/route')
const onePool = await import('../pools/[poolId]/route')
const { takeServerAway } = await import('@/lib/vdi/serverActions')
const { endUpdate } = await import('@/lib/vdi/poolUpdate')
const { makeBuild } = await import('@/__tests__/setup/vdi-build')

const ANNA = { id: 3, sid: 'S-1-5-21-1-2-3-1104', account: 'CORP\\anna', connected: true }
const BEN = { id: 4, sid: 'S-1-5-21-1-2-3-1105', account: 'CORP\\ben', connected: false }
const info = (...on: object[]) => ({ sessions: on, trialDays: 90, roleInService: true, overridden: [], welcomeMessage: false })
const somebody = (occupied: boolean) => ({ status: 'ok', occupied })
/** Nobody at the last look. */
const LOOKED = { serverInfo: info(), serverSeenAt: NOW, licenseServer: 'lic.corp.test' }
/** A look of that many minutes ago. */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)
const RAW = 'C:\\Users\\anna\\secret.docx'

const answer = async (res: Response) => [res.status, await res.json()]
const act = async (body: Record<string, unknown>) => answer(await callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: { desktopId: 'd1', ...body } as any }))
/** The code of a refusal. */
const refused = async (body: Record<string, unknown>) => { const [status, { error }] = await act(body); return [status, error] }
const close = async (body: any = { id: ANNA.id, sid: ANNA.sid }, params = { poolId: 'p1', desktopId: 'd1' }) => answer(await callRoute(sessions.DELETE as any, { params, body, method: 'DELETE' }))
const row = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
const change = (data: Record<string, unknown>) => prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data })
const journal = () => m.audit.mock.calls.map(([entry]) => entry)
/** The limit of the route fires when the test says so; the other limits are real. */
function limitInHand() {
  const real = AbortSignal.timeout.bind(AbortSignal)
  const hand = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 30_000 ? hand.signal : real(ms)))
  return () => hand.abort(new DOMException('too long', 'TimeoutError'))
}

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // As the real one: the wrapper then writes no row of its own.
  m.audit.mockReset().mockImplementation(async () => { markAuditExplicit(); return 'a' })
  m.conn.mockReset().mockImplementation(async (id: string) => ({ id }))
  m.pve.mockReset().mockResolvedValue({ name: 'app-1', status: 'running', uptime: 9_000 })
  m.read.mockReset().mockRejectedValue(new Error('a click asks who is on the server, and nothing else'))
  m.occupied.mockReset().mockResolvedValue(somebody(false))
  m.close.mockReset().mockResolvedValue({ ok: true, closed: true })
  m.live.mockReset().mockResolvedValue({ node: 'pve1', name: 'app-1' })
  m.inventory.mockReset().mockImplementation(async () => guests)
  await resetVdi()
  await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], bindUser: 'svc', bindPasswordEnc: 'enc', computersOu: 'OU=VDI,DC=corp,DC=test' } })
  await pool({ type: 'apps', domainId: 'dom1', namePattern: 'app-{n}', minSize: 1, maxSize: 1, spareCount: 0, sessionsPerServer: 10, licenseServer: 'new.corp.test', desktopNetworks: ['10.42.0.0/24'] })
  await desktop('d1', 28601, 'ready', { name: 'app-1', ...LOOKED })
})

it('never loads what signs everybody out', () => {
  expect(m.logoffLoaded).toBe(false)
})

describe('maintenance of a server', () => {
  it('goes on and off, each written once however often it is asked', async () => {
    for (const _ of [1, 2]) {
      const [status, { data }] = await act({ action: 'maintenance', on: true })
      expect([status, data.server]).toEqual([200, { maintenance: true, updating: false, seenAt: NOW.toISOString(), changedAt: (await row()).updatedAt.toISOString(), info: info() }])
    }
    expect((await row()).maintenanceAt).toBeInstanceOf(Date)
    for (const _ of [1, 2]) expect((await act({ action: 'maintenance', on: false }))[1].data.server.maintenance).toBe(false)
    expect((await row()).maintenanceAt).toBeNull()
    // Nor does the wrapper add a row for the calls that changed nothing.
    expect(journal()).toEqual([true, false].map(on => ({
      action: 'vdi.server.maintenance', category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'app-1', details: { poolId: 'p1', vmid: 28601, on },
    })))
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('keeps the date of the first call', async () => {
    await change({ maintenanceAt: NOW })
    await act({ action: 'maintenance', on: true })
    expect((await row()).maintenanceAt).toEqual(NOW)
  })

  it.each(['provisioning', 'error', 'deleting'])('is refused on a server that is not ready: %s', async (state) => {
    await change({ state })
    for (const on of [true, false]) expect(await refused({ action: 'maintenance', on })).toEqual([409, 'server_not_ready'])
    expect((await row()).maintenanceAt).toBeNull()
  })

  it('is refused on a desktop', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'persistent' } })
    expect(await refused({ action: 'maintenance', on: true })).toEqual([409, 'not_an_apps_server'])
    expect((await row()).maintenanceAt).toBeNull()
  })

  it.each([{ action: 'maintenance' }, { action: 'maintenance', on: 'yes' }, { action: 'maintenance', on: true, force: true }, { action: 'delete', force: 'yes' }, { action: 'retry', forced: true }])('refuses the body %j', async (body) => {
    expect(await refused(body)).toEqual([400, 'invalid_input'])
  })
})

describe.each(['retry', 'delete'] as const)('%s of a ready server', (action) => {
  const go = (force?: boolean) => refused({ action, ...(force !== undefined && { force }) })
  const maintained = () => change({ maintenanceAt: NOW })
  const deleted = async () => (await row()).state === 'deleting'

  it('asks for the maintenance first, forced or not, and nothing of the server', async () => {
    m.occupied.mockResolvedValue(somebody(true))
    for (const force of [undefined, true]) expect(await go(force)).toEqual([409, 'server_not_in_maintenance'])
    expect(m.pve).not.toHaveBeenCalled()
    expect(m.occupied).not.toHaveBeenCalled()
    expect(await deleted()).toBe(false)
  })

  it('asks who is on it there and then: a session opened since the last look refuses it, forced or not', async () => {
    await maintained()
    m.occupied.mockResolvedValue(somebody(true))
    for (const force of [undefined, false, true]) expect(await go(force)).toEqual([409, 'server_has_sessions'])
    expect(m.occupied).toHaveBeenCalledTimes(3)
    expect(m.read).not.toHaveBeenCalled()
    expect(await deleted()).toBe(false)
  })

  it('goes on when everybody has left since the last look, and asks that alone', async () => {
    await maintained()
    await change({ serverInfo: info(ANNA) })
    expect((await act({ action }))[0]).toBe(200)
    expect(m.occupied).toHaveBeenCalledWith({ conn: { id: 'c1' }, node: 'pve1', vmid: 28601 }, expect.any(AbortSignal))
    expect(m.read).not.toHaveBeenCalled()
    expect(await deleted()).toBe(true)
    expect(journal()).toEqual([expect.objectContaining({ action: `vdi.desktop.${action}`, resourceId: 'd1' })])
    expect(journal()[0].details).not.toHaveProperty('forced')
  })

  it.each([
    ['the agent says nothing', () => m.occupied.mockResolvedValue({ status: 'pending' })],
    ['Windows fails to tell', () => m.occupied.mockResolvedValue({ status: 'pending', detail: RAW })],
    ['Proxmox fails under the question', () => m.occupied.mockRejectedValue(new Error(RAW))],
    ['Proxmox does not answer', () => m.pve.mockRejectedValue(new Error(RAW))],
    ['another VM has its VMID', () => m.pve.mockResolvedValue({ name: 'other', status: 'running' })],
    ['another VM, which is off, has its VMID', () => m.pve.mockResolvedValue({ name: 'other', status: 'stopped' })],
  ])('wants one more confirmation when %s, and writes that it was given', async (_what, silence) => {
    await maintained()
    silence()
    const [status, body] = await act({ action })
    expect([status, body]).toEqual([409, { error: 'server_silent' }])
    expect(await deleted()).toBe(false)
    m.audit.mockClear()
    expect((await act({ action, force: true }))[0]).toBe(200)
    expect(await deleted()).toBe(true)
    expect(journal()).toEqual([expect.objectContaining({ action: `vdi.desktop.${action}`, details: expect.objectContaining({ forced: true }) })])
    expect(JSON.stringify(journal())).not.toContain('secret')
  })

  it('is refused, forced or not, when nobody can tell and people were seen a moment ago', async () => {
    await maintained()
    m.occupied.mockResolvedValue({ status: 'pending' })
    await change({ serverInfo: info(ANNA), serverSeenAt: ago(4) })
    for (const force of [undefined, true]) expect(await go(force)).toEqual([409, 'server_has_sessions'])
    // Nor does it matter why nobody can tell.
    m.pve.mockRejectedValue(new Error(RAW))
    expect(await go(true)).toEqual([409, 'server_has_sessions'])
    expect(await deleted()).toBe(false)
  })

  it.each([['people seen more than 5 minutes ago', [ANNA], 6], ['nobody seen a moment ago', [], 1]])('is forced over %s', async (_what, on, minutes) => {
    await maintained()
    m.occupied.mockResolvedValue({ status: 'pending' })
    await change({ serverInfo: info(...on), serverSeenAt: ago(minutes) })
    expect(await go()).toEqual([409, 'server_silent'])
    expect((await act({ action, force: true }))[0]).toBe(200)
    expect(await deleted()).toBe(true)
  })

  it('takes the look that came while the server was asked', async () => {
    await maintained()
    m.occupied.mockImplementation(async () => { await change({ serverInfo: info(ANNA), serverSeenAt: ago(0) }); return { status: 'pending' } })
    expect(await go(true)).toEqual([409, 'server_has_sessions'])
    expect(await deleted()).toBe(false)
  })

  it('asks nothing of a server that is off: nobody is on it', async () => {
    await maintained()
    await change({ serverInfo: info(ANNA) })
    m.pve.mockResolvedValue({ name: 'app-1', status: 'stopped' })
    expect((await act({ action }))[0]).toBe(200)
    expect(m.occupied).not.toHaveBeenCalled()
    expect(await deleted()).toBe(true)
    expect(journal()[0].details).not.toHaveProperty('forced')
  })

  it('does not say forced when nothing had to be', async () => {
    await maintained()
    expect((await act({ action, force: true }))[0]).toBe(200)
    expect(journal()[0].details).not.toHaveProperty('forced')
  })

  it('waits for its turn, and no longer than the limit', async () => {
    await maintained()
    const fire = limitInHand()
    let free = () => {}
    const other = inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(r => { free = r }))
    const answered = go()
    await vi.waitFor(() => expect(m.pve).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 50))
    expect(m.occupied).not.toHaveBeenCalled()
    fire()
    expect(await answered).toEqual([409, 'server_silent'])
    free()
    await other
    await vi.waitFor(() => expect(_agentTurns()).toBe(0))
    expect(m.occupied).not.toHaveBeenCalled()
    expect(await deleted()).toBe(false)
  })

  it('waits no longer than the limit for what comes before the server either', async () => {
    await maintained()
    const fire = limitInHand()
    m.conn.mockImplementation(() => new Promise(() => {}))
    const answered = go()
    await vi.waitFor(() => expect(m.conn).toHaveBeenCalled())
    fire()
    expect(await answered).toEqual([409, 'server_silent'])
  })

  it('is given up when the maintenance ends while the server is read, forced or not', async () => {
    for (const [force, said] of [[false, somebody(false)], [true, { status: 'pending' }]] as const) {
      await maintained()
      m.occupied.mockImplementationOnce(async () => { await change({ maintenanceAt: null }); return said })
      expect(await go(force)).toEqual([409, 'server_not_in_maintenance'])
      expect(await deleted()).toBe(false)
    }
  })

  it('is as for a desktop when the server fell in error meanwhile: nothing had to be forced', async () => {
    for (const [force, said] of [[false, somebody(false)], [true, { status: 'pending' }]] as const) {
      await change({ state: 'ready', error: null, maintenanceAt: NOW })
      m.audit.mockClear()
      m.occupied.mockImplementationOnce(async () => { await change({ state: 'error', error: 'vm_missing' }); return said })
      expect((await act({ action, force }))[0]).toBe(200)
      expect(await deleted()).toBe(true)
      expect(journal()[0].details).toEqual({ poolId: 'p1', vmid: 28601, ...(action === 'retry' ? { error: 'vm_missing' } : { vdiUserId: null }) })
    }
  })

  it('answers not_found when the server is gone meanwhile', async () => {
    await maintained()
    m.occupied.mockImplementationOnce(async () => { await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } }); return somebody(false) })
    expect(await go()).toEqual([404, 'not_found'])
    expect(journal().filter(e => e.status !== 'failure')).toEqual([])
  })
})

describe('a server that is not ready', () => {
  it.each([
    ['in error', { state: 'error', error: 'rdp_role_failed' }],
    ['waiting for its boot', { state: 'provisioning', prepStep: 'boot' }],
  ])('%s is recreated or deleted as a desktop, and asked nothing', async (_what, data) => {
    for (const action of ['retry', 'delete']) {
      await change(data)
      expect((await act({ action }))[0]).toBe(200)
      expect((await row()).state).toBe('deleting')
    }
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('is not taken by the way of the others once it is ready again', async () => {
    for (const action of ['retry', 'delete']) {
      vi.spyOn(prismaTest.vdiDesktop, 'findFirst').mockResolvedValueOnce({ ...(await row()), state: 'error', error: 'vm_missing' })
      expect(await refused({ action })).toEqual([409, 'server_not_in_maintenance'])
      expect((await row()).state).toBe('ready')
    }
  })

  it.each(['configure', 'join', 'verify', 'role'])('is neither in the step %s, forced or not', async (prepStep) => {
    await change({ state: 'provisioning', prepStep })
    for (const action of ['retry', 'delete']) for (const force of [false, true]) expect(await refused({ action, force })).toEqual([409, 'provisioning'])
    expect((await row()).state).toBe('provisioning')
  })
})

describe.each(['retry', 'delete'] as const)('%s of a server that was ready and whose VM is not in the inventory any more', (action) => {
  const go = (force?: boolean) => refused({ action, ...(force !== undefined && { force }) })
  const state = async () => (await row()).state
  beforeEach(() => change({ state: 'error', error: 'vm_missing', rdpCertFingerprint: 'sha256:aa' }))

  it('is refused while its VM is there with people on it, forced or not', async () => {
    m.occupied.mockResolvedValue(somebody(true))
    for (const force of [undefined, true]) expect(await go(force)).toEqual([409, 'server_has_sessions'])
    expect(m.live).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 28601, 'pve1')
    expect(await state()).toBe('error')
  })

  it('goes on when its VM is there with nobody on it, without a word of the maintenance', async () => {
    expect((await act({ action }))[0]).toBe(200)
    expect(m.occupied).toHaveBeenCalledTimes(1)
    expect(await state()).toBe('deleting')
    expect(journal()[0].details).not.toHaveProperty('forced')
  })

  it('goes on when its VM is there and off: nobody is on it', async () => {
    m.pve.mockResolvedValue({ name: 'app-1', status: 'stopped' })
    expect((await act({ action }))[0]).toBe(200)
    expect(m.occupied).not.toHaveBeenCalled()
    expect(await state()).toBe('deleting')
  })

  it.each([
    ['its VM is there and nobody can tell who is on it', () => m.occupied.mockResolvedValue({ status: 'pending' })],
    ['Proxmox does not say whether it is there', () => m.live.mockRejectedValue(new Error(RAW))],
    ['its VMID has another name', () => { m.live.mockResolvedValue({ node: 'pve1', name: 'renamed' }); m.pve.mockResolvedValue({ name: 'renamed', status: 'running' }) }],
  ])('wants one more confirmation when %s, and writes that it was given', async (_what, silence) => {
    silence()
    expect(await go()).toEqual([409, 'server_silent'])
    expect(await state()).toBe('error')
    m.audit.mockClear()
    expect((await act({ action, force: true }))[0]).toBe(200)
    expect(await state()).toBe('deleting')
    expect(journal()).toEqual([expect.objectContaining({ action: `vdi.desktop.${action}`, details: expect.objectContaining({ forced: true }) })])
    expect(JSON.stringify(journal())).not.toContain('secret')
  })

  it('is refused, forced or not, when nobody can tell and people were seen a moment ago', async () => {
    m.live.mockRejectedValue(new Error(RAW))
    await change({ serverInfo: info(ANNA), serverSeenAt: ago(2) })
    for (const force of [undefined, true]) expect(await go(force)).toEqual([409, 'server_has_sessions'])
    expect(await state()).toBe('error')
  })

  it('goes on once Proxmox itself says that there is no such VM', async () => {
    m.live.mockResolvedValue(null)
    await change({ serverInfo: info(ANNA), serverSeenAt: ago(1) })
    expect((await act({ action }))[0]).toBe(200)
    expect(m.pve).not.toHaveBeenCalled()
    expect(await state()).toBe('deleting')
    expect(journal()[0].details).not.toHaveProperty('forced')
  })

  it('has the rules of its new state when it came back while it was asked', async () => {
    m.occupied.mockImplementationOnce(async () => { await change({ state: 'ready', error: null }); return somebody(false) })
    expect(await go()).toEqual([409, 'server_not_in_maintenance'])
    expect(await state()).toBe('ready')
  })

  it('waits no longer than the limit, all of it together', async () => {
    const fire = limitInHand()
    m.live.mockImplementation(() => new Promise(() => {}))
    const answered = go()
    await vi.waitFor(() => expect(m.live).toHaveBeenCalled())
    fire()
    expect(await answered).toEqual([409, 'server_silent'])
  })

  it.each([
    ['that never was ready', { rdpCertFingerprint: null }],
    ['whose preparation failed', { error: 'rdp_role_failed' }],
  ])('asks nothing of one %s', async (_what, data) => {
    await change(data)
    expect((await act({ action }))[0]).toBe(200)
    expect(m.live).not.toHaveBeenCalled()
    expect(m.pve).not.toHaveBeenCalled()
    expect(await state()).toBe('deleting')
  })
})

describe('a ready server that would not be replaced', () => {
  const ofPool = (data: Record<string, unknown>) => prismaTest.vdiPool.update({ where: { id: 'p1' }, data })
  const replaced = async () => (await act({ action: 'retry' }))[0]
  beforeEach(() => change({ maintenanceAt: NOW }))

  it.each([
    ['in a paused pool', () => ofPool({ enabled: false })],
    ['in a pool that is held', () => ofPool({ lastError: 'template_missing' })],
    ['in a pool with more servers than its number', () => desktop('d2', 28602, 'ready', { name: 'app-2' })],
    ['in a pool with more servers than its number, one in error', () => desktop('d2', 28602, 'error', { name: 'app-2', error: 'rdp_role_failed' })],
    ['in a pool that three failures hold, before a pass has written it', async () => {
      await ofPool({ minSize: 9, maxSize: 9 })
      for (const n of [2, 3, 4]) await desktop(`d${n}`, 28600 + n, 'error', { name: `app-${n}`, error: 'rdp_role_failed' })
    }],
  ])('is not recreated %s, forced or not, and is asked nothing', async (_what, given) => {
    await given()
    for (const force of [undefined, true]) expect(await refused({ action: 'retry', force })).toEqual([409, 'server_not_replaced'])
    expect(m.pve).not.toHaveBeenCalled()
    expect(m.occupied).not.toHaveBeenCalled()
    expect((await row()).state).toBe('ready')
    // Deleting it is another matter.
    expect((await act({ action: 'delete' }))[0]).toBe(200)
  })

  it('is recreated in a pool that has its number, those on their way out left aside', async () => {
    await desktop('d2', 28602, 'deleting', { name: 'app-2' })
    expect(await replaced()).toBe(200)
  })

  it('is recreated as before once in error, and so is a desktop', async () => {
    await ofPool({ enabled: false, lastError: 'template_missing' })
    await change({ state: 'error', error: 'rdp_role_failed' })
    expect(await replaced()).toBe(200)
    await ofPool({ type: 'persistent' })
    await change({ state: 'error', error: 'rdp_boot_failed' })
    expect(await replaced()).toBe(200)
  })
})

describe.each(['persistent', 'apps'])('a row that changed since it was read, in a pool of type %s', (type) => {
  beforeEach(() => prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type } }))
  /** What the route reads first: a row in error. */
  const stale = async () => { vi.spyOn(prismaTest.vdiDesktop, 'findFirst').mockResolvedValueOnce({ ...(await row()), state: 'error', error: 'vm_missing' }) }

  it.each(['retry', 'delete'])('%s answers for the state it has now', async (action) => {
    await stale()
    await change({ state: 'provisioning', prepStep: 'configure' })
    expect(await refused({ action })).toEqual([409, 'provisioning'])
    expect((await row()).state).toBe('provisioning')
    await stale()
    await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
    expect(await refused({ action })).toEqual([404, 'not_found'])
  })
})

it('answers not_found for the maintenance of a server that is gone since it was read', async () => {
  vi.spyOn(prismaTest.vdiDesktop, 'findFirst').mockResolvedValueOnce(await row())
  await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
  expect(await refused({ action: 'maintenance', on: true })).toEqual([404, 'not_found'])
})

describe('a desktop', () => {
  beforeEach(() => prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'persistent' } }))

  it('is rebuilt in error only, and deleted without a question; force changes nothing', async () => {
    for (const force of [undefined, true]) expect(await refused({ action: 'retry', ...(force && { force }) })).toEqual([409, 'not_in_error'])
    expect((await act({ action: 'delete', force: true }))[0]).toBe(200)
    expect((await row()).state).toBe('deleting')
    expect(journal().at(-1).details).toEqual({ poolId: 'p1', vmid: 28601, vdiUserId: null })
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('has no server in the list, and a server has what was last seen on it', async () => {
    const listed = async () => (await (await callRoute(desktops.GET as any, { params: { poolId: 'p1' } })).json()).data[0].server
    await change({ serverInfo: info(ANNA), maintenanceAt: NOW })
    expect(await listed()).toBeNull()
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'apps' } })
    expect(await listed()).toEqual({ maintenance: true, updating: false, seenAt: NOW.toISOString(), changedAt: (await row()).updatedAt.toISOString(), info: info(ANNA) })
  })
})

describe('DELETE .../desktops/{desktopId}/sessions', () => {
  beforeEach(() => change({ serverInfo: info(ANNA, BEN) }))

  it.each([['out of maintenance', null], ['in maintenance', NOW]])('signs one person out, %s, and takes them out of what is shown', async (_what, maintenanceAt) => {
    await change({ maintenanceAt })
    expect(await close()).toEqual([200, { data: { closed: true } }])
    expect(m.close).toHaveBeenCalledTimes(1)
    expect(m.close).toHaveBeenCalledWith({ conn: { id: 'c1' }, node: 'pve1', vmid: 28601 }, { id: ANNA.id, sid: ANNA.sid }, expect.any(AbortSignal))
    expect(await row()).toMatchObject({ serverInfo: info(BEN), serverSeenAt: NOW, state: 'ready' })
    expect(journal()).toEqual([{
      action: 'vdi.server.session_close', category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'app-1',
      details: { poolId: 'p1', vmid: 28601, sessionId: ANNA.id, sid: ANNA.sid, account: ANNA.account },
    }])
  })

  it('names nobody when the last look did not have that session, by its number and its SID', async () => {
    expect((await close({ id: ANNA.id, sid: BEN.sid }))[0]).toBe(200)
    expect(journal()[0].details).toMatchObject({ sid: BEN.sid, account: null })
    expect((await row()).serverInfo).toEqual(info(ANNA, BEN))
  })

  it('leaves the look that came meanwhile as it is', async () => {
    const later = { serverInfo: info(BEN), serverSeenAt: new Date(NOW.getTime() + 60_000) }
    m.close.mockImplementationOnce(async () => { await change(later); return { ok: true, closed: true } })
    expect((await close())[0]).toBe(200)
    expect(await row()).toMatchObject(later)
  })

  it('never writes over a look stored between its reading and its writing', async () => {
    const later = { serverInfo: info(ANNA), serverSeenAt: new Date(NOW.getTime() + 60_000) }
    const real = prismaTest.vdiDesktop.findUnique.bind(prismaTest.vdiDesktop)
    vi.spyOn(prismaTest.vdiDesktop, 'findUnique').mockImplementationOnce((async (args: any) => { const read = await real(args); await change(later); return read }) as any)
    expect((await close())[0]).toBe(200)
    expect(await row()).toMatchObject(later)
  })

  it('never puts both back when two people are signed out at once', async () => {
    expect((await Promise.all([close(), close({ id: BEN.id, sid: BEN.sid })])).map(([status]) => status)).toEqual([200, 200])
    // One of the two may lose the race: the other person is never put back in its place.
    const left = ((await row()).serverInfo as any).sessions
    expect(left.length).toBeLessThan(2)
  })

  it('says that the session is gone, or somebody else\'s by now', async () => {
    m.close.mockResolvedValue({ ok: true, closed: false })
    expect(await close()).toEqual([409, { error: 'session_gone' }])
    expect((await row()).serverInfo).toEqual(info(ANNA, BEN))
    expect(journal()).toEqual([expect.objectContaining({ action: 'vdi.server.session_close', status: 'failure', errorMessage: 'session_gone' })])
  })

  it('has nobody to sign out of a server that is off', async () => {
    m.pve.mockResolvedValue({ name: 'app-1', status: 'stopped' })
    expect(await close()).toEqual([409, { error: 'session_gone' }])
    expect(m.close).not.toHaveBeenCalled()
  })

  it.each([
    ['the agent says nothing', () => m.close.mockResolvedValue({ ok: false, detail: 'agent_silent' })],
    ['Proxmox fails under the call', () => m.close.mockRejectedValue(new Error(RAW))],
    ['Proxmox does not answer', () => m.pve.mockRejectedValue(new Error(RAW))],
    ['another VM has its VMID', () => m.pve.mockResolvedValue({ name: 'other', status: 'running' })],
  ])('answers server_silent when %s', async (_what, silence) => {
    silence()
    expect(await close()).toEqual([503, { error: 'server_silent' }])
    expect((await row()).serverInfo).toEqual(info(ANNA, BEN))
    expect(JSON.stringify(journal())).not.toContain('secret')
  })

  it('answers server_silent at the limit', async () => {
    const fire = limitInHand()
    m.close.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 100)))
    const answered = close()
    await vi.waitFor(() => expect(m.close).toHaveBeenCalled())
    fire()
    expect(await answered).toEqual([503, { error: 'server_silent' }])
    await vi.waitFor(() => expect(_agentTurns()).toBe(0))
  })

  it('keeps what Windows said of a failure for the log', async () => {
    m.close.mockResolvedValue({ ok: false, detail: 'logoff: Win32Exception 0x00000005' })
    expect(await close()).toEqual([502, { error: 'session_close_failed' }])
    expect(JSON.stringify(journal())).not.toContain('Win32Exception')
    expect(vi.mocked(console.error).mock.calls.join()).toContain('Win32Exception')
  })

  it('waits for the turn of the server', async () => {
    let free = () => {}
    const other = inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(r => { free = r }))
    const answered = close()
    await vi.waitFor(() => expect(m.pve).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 50))
    expect(m.close).not.toHaveBeenCalled()
    free()
    await other
    expect((await answered)[0]).toBe(200)
  })

  it('is for a server that is ready', async () => {
    await change({ state: 'provisioning', prepStep: 'role' })
    expect(await close()).toEqual([409, { error: 'server_not_ready' }])
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('is refused on a desktop, to another tenant, in another pool, and to whom the guard refuses', async () => {
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    expect(await close(undefined, { poolId: 'p2', desktopId: 'd1' })).toEqual([404, { error: 'not_found' }])
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'persistent' } })
    expect(await close()).toEqual([404, { error: 'not_found' }])
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'apps' } })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect(await close()).toEqual([404, { error: 'not_found' }])
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await close())[0]).toBe(403)
    expect(m.pve).not.toHaveBeenCalled()
    expect(m.close).not.toHaveBeenCalled()
  })

  it.each([
    {}, { id: 3 }, { sid: ANNA.sid }, { id: 0, sid: ANNA.sid }, { id: -1, sid: ANNA.sid }, { id: 1.5, sid: ANNA.sid }, { id: 2 ** 31, sid: ANNA.sid }, { id: '3', sid: ANNA.sid },
    { id: 3, sid: 'anna' }, { id: 3, sid: `${ANNA.sid}; logoff` }, { id: 3, sid: ANNA.sid, account: 'CORP\\boss' },
  ])('refuses the body %j', async (body) => {
    expect(await close(body)).toEqual([400, { error: 'invalid_input' }])
    expect(m.pve).not.toHaveBeenCalled()
  })
})

describe('another tenant', () => {
  it('neither puts a server in maintenance, nor recreates it, nor deletes it', async () => {
    await change({ maintenanceAt: NOW })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    for (const body of [{ action: 'maintenance', on: false }, { action: 'retry', force: true }, { action: 'delete', force: true }]) expect(await refused(body)).toEqual([404, 'not_found'])
    expect(await row()).toMatchObject({ state: 'ready', maintenanceAt: NOW })
    expect(m.pve).not.toHaveBeenCalled()
  })
})

describe('DELETE of a pool of applications', () => {
  const remove = async (searchParams?: Record<string, string>) => answer(await callRoute(onePool.DELETE as any, { params: { poolId: 'p1' }, method: 'DELETE', searchParams }))
  const stored = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })

  it('is refused while the last looks show somebody, unless it is forced, which is written', async () => {
    await desktop('d2', 28602, 'ready', { name: 'app-2', ...LOOKED, serverInfo: info(ANNA) })
    for (const query of [undefined, { force: '0' }, { force: 'true' }]) expect(await remove(query)).toEqual([409, { error: 'server_has_sessions' }])
    expect((await stored()).deletingAt).toBeNull()
    expect((await row()).state).toBe('ready')
    m.audit.mockClear()
    expect((await remove({ force: '1' }))[0]).toBe(202)
    expect((await stored()).deletingAt).toBeInstanceOf(Date)
    expect((await row()).state).toBe('deleting')
    expect(journal()).toEqual([expect.objectContaining({ action: 'vdi.pool.delete', details: { desktops: 2, forced: true } })])
  })

  it('goes on when nobody was on them, whatever a server on its way out showed, and asks nothing', async () => {
    await change({ serverSeenAt: ago(4) })
    await desktop('d2', 28602, 'deleting', { name: 'app-2', serverInfo: info(ANNA) })
    await desktop('d3', 28603, 'provisioning', { name: 'app-3' })
    expect((await remove())[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 2 })
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('does not say forced when nobody was on them', async () => {
    await change({ serverSeenAt: ago(0) })
    expect((await remove({ force: '1' }))[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 1 })
  })

  const shown = (status: string, name = 'app-1') => guests.set(28601, { node: 'pve1', status, name, template: false })

  it.each([
    ['was never looked at', { serverInfo: null, serverSeenAt: null }, () => shown('running')],
    ['said nothing for 6 minutes', { serverSeenAt: new Date(Date.now() - 6 * 60_000) }, () => shown('running')],
    ['said nothing for 6 minutes, its power unknown', { serverSeenAt: new Date(Date.now() - 6 * 60_000) }, () => {}],
    ['said nothing for 6 minutes, the inventory unreadable', { serverSeenAt: new Date(Date.now() - 6 * 60_000) }, () => m.inventory.mockRejectedValue(new Error(RAW))],
    ['said nothing for 6 minutes, another VM, off, under its VMID', { serverSeenAt: new Date(Date.now() - 6 * 60_000) }, () => shown('stopped', 'other')],
  ])('wants one more confirmation when a ready server %s, and writes that it was given', async (_what, data, given) => {
    await change({ serverInfo: info(), ...data } as any)
    given()
    expect(await remove()).toEqual([409, { error: 'server_silent' }])
    expect((await stored()).deletingAt).toBeNull()
    m.audit.mockClear()
    expect((await remove({ force: '1' }))[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 1, forced: true })
  })

  // It may still run, with people on it: the inventory only stopped showing it under its name.
  describe('with a server that was ready and whose VM went missing', () => {
    const missing = { state: 'error', error: 'vm_missing', rdpCertFingerprint: 'sha256:aa' }

    it.each([
      ['its last look, empty, is 6 minutes old', { serverSeenAt: ago(6) }],
      ['it was never looked at', { serverInfo: null, serverSeenAt: null }],
    ])('wants one more confirmation when %s, asks Proxmox nothing, and writes that it was given', async (_what, look) => {
      await change({ serverInfo: info(), ...missing, ...look } as any)
      expect(await remove()).toEqual([409, { error: 'server_silent' }])
      expect((await stored()).deletingAt).toBeNull()
      m.audit.mockClear()
      expect((await remove({ force: '1' }))[0]).toBe(202)
      expect(journal()[0].details).toEqual({ desktops: 1, forced: true })
      expect(m.live).not.toHaveBeenCalled()
      expect(m.pve).not.toHaveBeenCalled()
    })

    it.each([
      // A date is taken in the test: the file may run for longer than what is left of these 5 minutes.
      ['showed nobody a moment ago', () => ({ serverSeenAt: ago(4) })],
      ['had never been ready', () => ({ serverSeenAt: null, rdpCertFingerprint: null })],
      ['is in error for something else', () => ({ serverSeenAt: ago(6), error: 'rdp_role_failed' })],
    ])('goes on when it %s', async (_what, data) => {
      await change({ serverInfo: info(), ...missing, ...data() } as any)
      expect((await remove())[0]).toBe(202)
      expect(journal()[0].details).toEqual({ desktops: 1 })
    })

    it('says that there are people when its last look showed some', async () => {
      await change({ ...missing, serverInfo: info(ANNA), serverSeenAt: ago(1) } as any)
      expect(await remove()).toEqual([409, { error: 'server_has_sessions' }])
    })
  })

  it('says that there are people before it says that a server is silent', async () => {
    await desktop('d2', 28602, 'ready', { name: 'app-2', ...LOOKED, serverInfo: info(ANNA) })
    expect(await remove()).toEqual([409, { error: 'server_has_sessions' }])
  })

  // The inventory is a cache: the server may be on again, with people back on it.
  it.each([
    ['ready', { state: 'ready' }],
    ['one whose VM went missing', { state: 'error', error: 'vm_missing', rdpCertFingerprint: 'sha256:aa' }],
  ])('is refused when a server shown off had people on it a moment ago, %s', async (_what, data) => {
    await change({ ...data, serverInfo: info(ANNA), serverSeenAt: ago(4) } as any)
    shown('stopped')
    expect(await remove()).toEqual([409, { error: 'server_has_sessions' }])
    expect((await stored()).deletingAt).toBeNull()
    m.audit.mockClear()
    expect((await remove({ force: '1' }))[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 1, forced: true })
  })

  it.each([
    ['had people on it 6 minutes ago', () => ({ serverInfo: info(ANNA), serverSeenAt: ago(6) })],
    ['had nobody on it a moment ago', () => ({ serverInfo: info(), serverSeenAt: ago(1) })],
    ['had nobody on it 6 minutes ago', () => ({ serverInfo: info(), serverSeenAt: ago(6) })],
    ['was never looked at', () => ({ serverInfo: null, serverSeenAt: null })],
  ])('counts nobody on a server that is off and %s', async (_what, look) => {
    await change(look() as any)
    shown('stopped')
    expect((await remove())[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 1 })
  })

  it('does not count the people last seen on a server that is being destroyed', async () => {
    await change({ state: 'deleting', serverInfo: info(ANNA), serverSeenAt: ago(1) })
    expect((await remove())[0]).toBe(202)
  })

  it('does not wait for the word of a server that is not ready', async () => {
    await change({ state: 'provisioning', prepStep: 'role', serverSeenAt: null })
    expect((await remove())[0]).toBe(202)
  })

  it('leaves a pool of desktops as before', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'persistent' } })
    await change({ serverInfo: info(ANNA) })
    expect((await remove())[0]).toBe(202)
    expect(journal()[0].details).toEqual({ desktops: 1 })
    expect(m.inventory).not.toHaveBeenCalled()
  })
})

describe('a server that the update of its pool replaces', () => {
  const UPDATE = { id: 'u1', poolId: 'p1' }
  const go = async () => takeServerAway(await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } }), await row(), false, 'u1')
  const place = (data: Record<string, unknown>) => prismaTest.vdiServerAccount.create({ data: { id: 'a1', desktopId: 'd1', poolId: 'p1', sid: ANNA.sid, accountName: 'anna', ours: true, placeAt: NOW, ...data } })
  beforeEach(async () => {
    await prismaTest.vdiPoolUpdate.deleteMany({})
    await prismaTest.vdiTemplateBuild.deleteMany({})
    await prismaTest.vdiTemplate.deleteMany({})
    await makeBuild({ id: 'b1', step: 'done', vmid: 501 })
    await prismaTest.vdiPoolUpdate.create({ data: { ...UPDATE, buildId: 'b1', version: 2, fromVmid: 28600, startAt: NOW, state: 'running', createdBy: 'admin' } })
    // Closed by its administrator, before the update: nothing on it says which one goes on.
    await change({ maintenanceAt: NOW, updateId: null })
  })

  it('goes once nobody is on it, and is known as one of the update', async () => {
    await place({ heldUntil: ago(1) })
    expect(await go()).toEqual({ ok: true, forced: false })
    expect(await row()).toMatchObject({ state: 'deleting', updateId: 'u1' })
  })

  it('stays while somebody is being let in, whom Windows does not show yet', async () => {
    await place({ heldUntil: new Date(Date.now() + 60_000) })
    expect(await go()).toEqual({ ok: false, code: 'server_has_sessions' })
    expect((await row()).state).toBe('ready')
  })

  it('stays while a portal has a session open on it', async () => {
    await place({ usedAt: NOW })
    await prismaTest.vdiRealm.upsert({ where: { id: 'ru' }, update: {}, create: { id: 'ru', kind: 'ldap', name: 'ru' } })
    await prismaTest.vdiUser.upsert({ where: { id: 'anna' }, update: {}, create: { id: 'anna', realmId: 'ru', tenantId: 'default', subject: 'anna', email: 'anna@x.test' } })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'anna', protocol: 'rdp', serverAccountId: 'a1' } })
    expect(await go()).toEqual({ ok: false, code: 'server_has_sessions' })
    await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { endedAt: NOW } })
    expect(await go()).toEqual({ ok: true, forced: false })
  })

  it('stays when the update was cancelled while Windows was answering', async () => {
    m.occupied.mockImplementation(async () => { await endUpdate(UPDATE, 'cancelled', null, NOW); return somebody(false) })
    expect(await go()).toBe('changed')
    expect(await row()).toMatchObject({ state: 'ready', maintenanceAt: NOW })
  })
})
