/**
 * roadmap#285: the applications of a pool, and who may open them. Rows and the
 * wrapper that writes the missing audit rows are real; Proxmox and Windows are faked.
 */
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, guests, NOW, pool, resetVdi } from './vdiFixtures'

const m = vi.hoisted(() => ({
  audit: vi.fn<(...a: any[]) => Promise<string>>(),
  pve: vi.fn<(...a: any[]) => Promise<any>>(),
  menu: vi.fn<(...a: any[]) => Promise<any>>(),
  programs: vi.fn<(...a: any[]) => Promise<any>>(),
  publish: vi.fn<(...a: any[]) => Promise<any>>(),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: m.audit }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests, guestOnPve: async () => null }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pve }))
vi.mock('@/lib/vdi/windowsGuest', async io => ({ ...(await io<typeof import('@/lib/vdi/windowsGuest')>()), readStartMenu: m.menu, readPrograms: m.programs, publishApps: m.publish }))

const { markAuditExplicit } = await import('@/lib/audit/scope')
const { _agentTurns, inAgentTurn } = await import('@/lib/vdi/agentTurns')
const { holds, newAlias } = await import('@/lib/vdi/apps')
const list = await import('../pools/[poolId]/apps/route')
const one = await import('../pools/[poolId]/apps/[appId]/route')
const read = await import('../pools/[poolId]/apps/read/route')
const rights = await import('../pools/[poolId]/apps/[appId]/entitlements/route')

const INFO = { sessions: [], trialDays: 90, roleInService: true, overridden: [], welcomeMessage: false }
const CALC = { name: 'Calc', path: 'C:\\Windows\\calc.exe' }
const EDIT = { name: 'Editor', path: 'C:\\Program Files\\Edit\\edit.exe', args: '-n' }
const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#e57000' } }).withExif({ IFD0: { Copyright: 'guest' } }).png().toBuffer()
const ICON = `data:image/png;base64,${png.toString('base64')}`

const answer = async (res: Response) => [res.status, await res.json()] as [number, any]
const call = async (handler: unknown, method: string, body?: any, params: Record<string, string> = {}, searchParams?: Record<string, string>) =>
  answer(await callRoute(handler as any, { method: method as any, params: { poolId: 'p1', ...params }, ...(body !== undefined && { body }), searchParams }))
const add = (...apps: object[]) => call(list.POST, 'POST', { apps })
const shown = async () => (await call(list.GET, 'GET'))[1].data
const change = (appId: string, body: object) => call(one.PATCH, 'PATCH', body, { appId })
const remove = (appId: string) => call(one.DELETE, 'DELETE', undefined, { appId })
const menu = () => call(read.POST, 'POST', {})
const refused = async (asked: Promise<[number, any]>) => { const [status, body] = await asked; return [status, body.error] }

const app = (id: string, over: Record<string, unknown> = {}) => prismaTest.vdiApp.create({ data: { id, poolId: 'p1', alias: newAlias(), name: id, path: `C:\\apps\\${id}.exe`, ...over } })
const server = (n: number, over: Record<string, unknown> = {}) => desktop(`d${n}`, 28600 + n, 'ready', { name: `srv-${n}`, serverInfo: INFO, ...over })
const changeServer = (n: number, data: Record<string, unknown>) => prismaTest.vdiDesktop.update({ where: { id: `d${n}` }, data })
const names = async () => (await prismaTest.vdiApp.findMany({ orderBy: { name: 'asc' } })).map(a => a.name)
const journal = () => m.audit.mock.calls.map(([entry]) => entry)
/** Every program asked about is on the server, with this icon. */
const there = (icon: string | null) => async (_t: unknown, { paths }: { paths: string[] }) => ({ status: 'ok', programs: paths.map(() => ({ exists: true, icon })) })
/** The servers of the last publication, by VMID, with what each was sent. */
const published = () => m.publish.mock.calls.map(([target, { apps }]) => [target.vmid, apps.map((a: any) => a.path).toSorted()])
const quiet = () => vi.waitFor(() => expect(_agentTurns()).toBe(0))
/** The limit of a question fires when the test says so; the others are real. */
function limitInHand() {
  const real = AbortSignal.timeout.bind(AbortSignal)
  const hand = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 30_000 ? hand.signal : real(ms)))
  return () => hand.abort(new DOMException('too long', 'TimeoutError'))
}

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.audit.mockReset().mockImplementation(async () => { markAuditExplicit(); return 'a' })
  m.pve.mockReset().mockImplementation(async (_c, path: string) => ({ name: `srv-${Number(/qemu\/(\d+)/.exec(path)![1]) - 28600}`, status: 'running' }))
  m.menu.mockReset().mockResolvedValue({ status: 'ok', programs: [] })
  m.programs.mockReset().mockImplementation(there(png.toString('base64')))
  m.publish.mockReset().mockResolvedValue({ ok: true, missing: [] })
  await resetVdi()
  await pool({ type: 'apps', namePattern: 'srv-{n}', minSize: 1, maxSize: 1, spareCount: 0 })
  await server(1)
})

// A route does not wait for its publication: none may be left for the next test.
afterEach(async () => {
  await new Promise(r => setTimeout(r, 50))
  await quiet()
})

describe('adding applications', () => {
  it('keeps them under an alias of ours, with an icon encoded here, and gives them to the servers at once', async () => {
    await server(2)
    const [status, { data }] = await add({ ...CALC, icon: ICON }, { ...EDIT, identity: 'Edit.App', icon: ICON })
    expect(status).toBe(201)
    expect(data).toEqual([
      { id: expect.any(String), name: 'Calc', path: CALC.path, args: null, enabled: true, icon: expect.stringMatching(/^data:image\/png;base64,/), entitlements: 0, servers: { ready: 2, holding: 0, missing: 0 } },
      expect.objectContaining({ name: 'Editor', path: EDIT.path, args: '-n' }),
    ])
    expect(m.programs).not.toHaveBeenCalled()
    const rows = await prismaTest.vdiApp.findMany({ orderBy: { name: 'asc' } })
    expect(rows.map(r => [r.poolId, r.identity])).toEqual([['p1', null], ['p1', 'Edit.App']])
    expect(new Set(rows.map(r => r.alias)).size).toBe(2)
    for (const { alias, icon } of rows) {
      expect(alias).toMatch(/^pxc-[0-9a-f]{12}$/)
      const about = await sharp(Buffer.from(icon!)).metadata()
      expect([about.format, about.width, about.height, about.exif]).toEqual(['png', 64, 64, undefined])
    }
    await vi.waitFor(async () => expect((await shown()).map((a: any) => a.servers)).toEqual([1, 2].map(() => ({ ready: 2, holding: 2, missing: 0 }))))
    expect(published().toSorted()).toEqual([28601, 28602].map(vmid => [vmid, [EDIT.path, CALC.path]]))
  })

  it('writes who added what, without the arguments', async () => {
    await add({ ...EDIT, args: '/password:hunter2', icon: ICON })
    const [{ id }] = await prismaTest.vdiApp.findMany()
    expect(journal()).toEqual([{ action: 'vdi.app.create', category: 'vdi', resourceType: 'vdi_app', resourceId: id, resourceName: 'Editor', details: { poolId: 'p1', poolName: 'sales', path: EDIT.path } }])
  })

  it('writes no argument of a refusal either', async () => {
    await app('Editor')
    m.audit.mockResolvedValue('a')
    expect(await refused(add({ ...EDIT, args: '/password:hunter2', icon: ICON }))).toEqual([409, 'name_taken'])
    expect(journal()).toEqual([expect.objectContaining({ action: 'vdi.app.create', status: 'failure', errorMessage: 'name_taken', resourceId: 'p1' })])
    expect(JSON.stringify(journal())).not.toContain('hunter2')
  })

  it('trims what was typed, and takes empty arguments for none', async () => {
    expect((await add({ name: ' Calc ', path: ` ${CALC.path} `, args: '  ' }))[0]).toBe(201)
    expect(await prismaTest.vdiApp.findMany()).toEqual([expect.objectContaining({ ...CALC, args: null })])
  })

  it('looks for a program without an icon on the ready server seen last, and takes its icon', async () => {
    await changeServer(1, { serverSeenAt: NOW })
    await server(2, { serverSeenAt: new Date(NOW.getTime() + 60_000) })
    await server(3)
    const [status, { data: [{ icon }] }] = await add(CALC)
    expect([status, icon]).toEqual([201, expect.stringMatching(/^data:image\/png;base64,/)])
    expect(m.programs.mock.calls).toEqual([[expect.objectContaining({ vmid: 28602 }), { paths: [CALC.path] }, expect.any(AbortSignal)]])
  })

  it('looks for all of them in one question, once each, and gives each its own icon', async () => {
    const red = (await sharp({ create: { width: 64, height: 64, channels: 4, background: '#ff0000' } }).png().toBuffer()).toString('base64')
    m.programs.mockImplementation(async (_t, { paths }) => ({ status: 'ok', programs: paths.map((p: string) => ({ exists: true, icon: p === EDIT.path ? red : null })) }))
    const [status, { data }] = await add(CALC, { ...CALC, name: 'Calc 2', args: '-2' }, EDIT)
    expect([status, data.map((a: any) => [a.name, a.icon !== null])]).toEqual([201, [['Calc', false], ['Calc 2', false], ['Editor', true]]])
    expect(m.programs.mock.calls.map(c => c[1])).toEqual([{ paths: [CALC.path, EDIT.path] }])
  })

  it('goes on without an icon when there is none, or when the one that came cannot be read', async () => {
    m.programs.mockImplementation(there(null))
    const [status, { data }] = await add({ ...CALC, icon: null }, { ...EDIT, icon: 'data:image/png;base64,AAAA' }, { name: 'Big', path: 'C:\\big.exe', icon: `data:image/png;base64,${'A'.repeat(100_000)}` })
    expect([status, data.map((a: any) => a.icon)]).toEqual([201, [null, null, null]])
    expect(m.programs).toHaveBeenCalledTimes(1)
  })

  it('adds none when one of them is not there', async () => {
    m.programs.mockImplementation(async (_t, { paths }) => ({ status: 'ok', programs: paths.map((p: string) => ({ exists: p === CALC.path, icon: null })) }))
    expect(await refused(add(CALC, EDIT))).toEqual([409, 'program_not_found'])
    expect(await names()).toEqual([])
    expect(m.publish).not.toHaveBeenCalled()
  })

  it.each([
    ['the agent says nothing', () => m.programs.mockResolvedValue({ status: 'pending' })],
    ['Windows fails', () => m.programs.mockResolvedValue({ status: 'pending', detail: 'script_failed' })],
    ['Proxmox fails', () => m.programs.mockRejectedValue(new Error('PVE 595'))],
    ['the server is off', () => m.pve.mockResolvedValue({ name: 'srv-1', status: 'stopped' })],
    ['another VM has its VMID', () => m.pve.mockResolvedValue({ name: 'other', status: 'running' })],
  ])('is server_silent when %s', async (_what, silence) => {
    silence()
    expect(await refused(add(CALC))).toEqual([503, 'server_silent'])
    expect(await names()).toEqual([])
  })

  it('has 30 seconds in all', async () => {
    const fire = limitInHand()
    let signal: AbortSignal | undefined
    m.programs.mockImplementationOnce((_t, _i, s) => { signal = s; return new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason))) })
    const asked = refused(add(CALC, EDIT))
    await vi.waitFor(() => expect(signal).toBeDefined())
    fire()
    expect(await asked).toEqual([503, 'server_silent'])
  })

  it('needs a ready server only for a program to look for', async () => {
    await changeServer(1, { state: 'error' })
    expect(await refused(add(CALC))).toEqual([409, 'no_ready_server'])
    expect((await add({ ...CALC, icon: ICON }))[0]).toBe(201)
  })

  it.each([
    ['a share', { path: '\\\\server\\share\\calc.exe' }],
    ['a script', { path: 'C:\\apps\\calc.cmd' }],
    ['a way up', { path: 'C:\\apps\\..\\calc.exe' }],
    ['a variable', { path: '%windir%\\calc.exe' }],
    ['no path', { path: undefined }],
    ['an empty name', { name: '  ' }],
    ['a name of 65 characters', { name: 'x'.repeat(65) }],
    ['a name on two lines', { name: 'a\nb' }],
    ['arguments of 1025 characters', { args: 'x'.repeat(1025) }],
    ['arguments on two lines', { args: '-a\r\n-b' }],
    ['an identity on two lines', { identity: 'a\nb' }],
    ['an alias of its own', { alias: 'pxc-000000000001' }],
  ])('refuses %s', async (_what, over) => {
    expect(await refused(add({ ...CALC, icon: ICON, ...over }))).toEqual([400, 'invalid_input'])
    expect(await names()).toEqual([])
  })

  it('takes 1 to 50 in one call', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `App ${i}`, path: `C:\\${i}.exe`, icon: 'none' }))
    expect(await refused(add())).toEqual([400, 'invalid_input'])
    expect(await refused(add(...many(51)))).toEqual([400, 'invalid_input'])
    expect((await add(...many(50)))[0]).toBe(201)
  })

  it('refuses a name of the pool, or twice the same, before a server is asked; another case is another name', async () => {
    await app('Calc')
    expect(await refused(add(CALC))).toEqual([409, 'name_taken'])
    expect(await refused(add(EDIT, { ...EDIT, path: 'C:\\b.exe' }))).toEqual([409, 'name_taken'])
    expect(m.programs).not.toHaveBeenCalled()
    expect((await add({ ...CALC, name: 'calc' }))[0]).toBe(201)
    expect(await names()).toHaveLength(2)
  })

  it('refuses the 51st, disabled ones counted, and all of its call', async () => {
    for (let i = 0; i < 49; i++) await app(`a${i}`, { enabled: false })
    expect(await refused(add({ ...CALC, icon: ICON }, { ...EDIT, icon: ICON }))).toEqual([409, 'too_many_apps'])
    expect(await names()).toHaveLength(49)
  })

  it('holds the 50 and the names against calls made at once', async () => {
    for (let i = 0; i < 48; i++) await app(`a${i}`)
    const said = await Promise.all([1, 2, 3, 4, 5].map(i => refused(add({ ...CALC, name: `New ${i}`, icon: ICON }))))
    expect(said.map(String).toSorted()).toEqual(['201,', '201,', ...Array(3).fill('409,too_many_apps')])
    await prismaTest.vdiApp.deleteMany()
    const same = await Promise.all([1, 2, 3].map(() => refused(add({ ...CALC, icon: ICON }))))
    expect(same.map(String).toSorted()).toEqual(['201,', '409,name_taken', '409,name_taken'])
  })

  it('refuses what one call to Windows could not carry, disabled ones counted', async () => {
    // Out of ASCII, a character takes six.
    for (let i = 0; i < 9; i++) await app(`a${i}`, { args: '한'.repeat(1000), enabled: false })
    expect(await refused(add({ ...EDIT, args: '한'.repeat(1000), icon: ICON }))).toEqual([201, undefined])
    expect(await refused(add({ ...CALC, args: '한'.repeat(1000), icon: ICON }))).toEqual([409, 'apps_too_long'])
    expect((await add({ ...CALC, icon: ICON }))[0]).toBe(201)
  })

  it('is for a pool of applications, which is not being deleted', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { deletingAt: NOW } })
    expect(await refused(add({ ...CALC, icon: ICON }))).toEqual([409, 'pool_deleting'])
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { deletingAt: null, type: 'persistent' } })
    expect(await refused(add({ ...CALC, icon: ICON }))).toEqual([409, 'not_an_apps_pool'])
    expect(await refused(menu())).toEqual([409, 'not_an_apps_pool'])
    expect(await refused(call(list.GET, 'GET'))).toEqual([409, 'not_an_apps_pool'])
  })
})

describe('the list', () => {
  it('says where each one is published, and where its program is missing', async () => {
    for (const n of [2, 3]) await server(n)
    await server(4, { state: 'error' })
    m.publish.mockImplementation(async ({ vmid }, { apps }) => (vmid === 28603 ? { ok: false, detail: 'agent_silent' } : { ok: true, missing: vmid === 28602 ? apps.filter((a: any) => a.name === 'Editor').map((a: any) => a.alias) : [] }))
    await add({ ...EDIT, icon: ICON }, { ...CALC, icon: ICON })
    await vi.waitFor(() => expect(m.publish).toHaveBeenCalledTimes(3))
    await quiet()
    const servers = async () => Object.fromEntries((await shown()).map((a: any) => [a.name, a.servers]))
    expect(await servers()).toEqual({ Calc: { ready: 3, holding: 2, missing: 0 }, Editor: { ready: 3, holding: 1, missing: 1 } })
  })

  it('is in the order of the names, with how many rights each has, and nothing of its alias', async () => {
    await app('b'); await app('a')
    await prismaTest.vdiAppEntitlement.create({ data: { id: 'e1', appId: 'b', vdiUserId: 'alice' } })
    const apps = await shown()
    expect(apps.map((a: any) => [a.id, a.entitlements, a.icon])).toEqual([['a', 0, null], ['b', 1, null]])
    expect(JSON.stringify(apps)).not.toContain('pxc-')
  })
})

describe('changing an application', () => {
  beforeEach(async () => { await app('calc', { icon: png, identity: 'Calc.App', args: '-s' }) })
  const row = () => prismaTest.vdiApp.findUniqueOrThrow({ where: { id: 'calc' } })

  it('gives the change to the servers at once, and asks nothing for a name or arguments', async () => {
    const [status, { data }] = await change('calc', { name: ' Sums ', args: '' })
    expect([status, data]).toEqual([200, expect.objectContaining({ id: 'calc', name: 'Sums', args: null })])
    expect(m.programs).not.toHaveBeenCalled()
    await vi.waitFor(async () => expect(holds(await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } }), await row())).toBe(true))
    expect(await row()).toMatchObject({ identity: 'Calc.App', alias: expect.stringMatching(/^pxc-/) })
  })

  it('looks for a new program, whose icon it takes, and forgets the identity of the old one', async () => {
    expect((await change('calc', { path: 'D:\\new.exe' }))[0]).toBe(200)
    expect(m.programs).toHaveBeenCalledExactlyOnceWith(expect.anything(), { paths: ['D:\\new.exe'] }, expect.any(AbortSignal))
    const { path, identity, icon } = await row()
    expect([path, identity]).toEqual(['D:\\new.exe', null])
    expect(Buffer.from(icon!).equals(png)).toBe(false)
  })

  it('knows its program in other capitals', async () => {
    expect((await change('calc', { path: 'c:\\APPS\\calc.exe' }))[0]).toBe(200)
    expect(m.programs).not.toHaveBeenCalled()
    expect(await row()).toMatchObject({ path: 'c:\\APPS\\calc.exe', identity: 'Calc.App' })
  })

  it('takes it from the servers when it is turned off, and gives it back', async () => {
    await change('calc', { enabled: false })
    await vi.waitFor(() => expect(published()).toEqual([[28601, []]]))
    await quiet()
    await change('calc', { enabled: true })
    await vi.waitFor(() => expect(published().at(-1)).toEqual([28601, ['C:\\apps\\calc.exe']]))
  })

  it('writes what changed, the arguments only as such', async () => {
    await change('calc', { name: 'Sums', args: '/password:hunter2' })
    expect(journal()).toEqual([{ action: 'vdi.app.update', category: 'vdi', resourceType: 'vdi_app', resourceId: 'calc', resourceName: 'Sums', details: { poolId: 'p1', poolName: 'sales', changes: { name: 'Sums' }, argsChanged: true } }])
  })

  it('is refused as an addition is', async () => {
    await app('other')
    expect(await refused(change('calc', { name: 'other' }))).toEqual([409, 'name_taken'])
    for (const body of [{}, { path: 'C:\\a.cmd' }, { path: 'C:\\..\\a.exe' }, { path: '\\\\nas\\a.exe' }, { icon: ICON }, { enabled: 'no' }]) expect(await refused(change('calc', body))).toEqual([400, 'invalid_input'])
    m.programs.mockResolvedValue({ status: 'ok', programs: [{ exists: false, icon: null }] })
    expect(await refused(change('calc', { path: 'C:\\b.exe' }))).toEqual([409, 'program_not_found'])
    m.programs.mockResolvedValue({ status: 'pending' })
    expect(await refused(change('calc', { path: 'C:\\b.exe' }))).toEqual([503, 'server_silent'])
    await changeServer(1, { state: 'error' })
    expect(await refused(change('calc', { path: 'C:\\b.exe' }))).toEqual([409, 'no_ready_server'])
    for (let i = 0; i < 9; i++) await app(`a${i}`, { args: '한'.repeat(1000) })
    await app('last', { args: '한'.repeat(1000) })
    expect(await refused(change('calc', { args: '한'.repeat(1000) }))).toEqual([409, 'apps_too_long'])
    expect(await row()).toMatchObject({ name: 'calc', path: 'C:\\apps\\calc.exe', args: '-s' })
    expect(m.publish).not.toHaveBeenCalled()
  })

  it('is not found once it was deleted while its program was looked for', async () => {
    m.programs.mockImplementation(async (_t, asked) => { await prismaTest.vdiApp.delete({ where: { id: 'calc' } }); return there(null)(_t, asked) })
    expect(await refused(change('calc', { path: 'C:\\b.exe' }))).toEqual([404, 'not_found'])
  })

  // Two changes at once: what goes with a program goes with it, whichever is written last.
  it('keeps the icon and the identity another change has just given the same program', async () => {
    const theirs = { path: 'D:\\NEW.exe', icon: new Uint8Array([1, 2, 3]), identity: 'New.App' }
    m.programs.mockImplementation(async (_t, asked) => { await prismaTest.vdiApp.update({ where: { id: 'calc' }, data: theirs }); return there(null)(_t, asked) })
    expect((await change('calc', { path: 'D:\\new.exe' }))[0]).toBe(200)
    const { path, icon, identity } = await row()
    expect([path, [...icon!], identity]).toEqual(['D:\\new.exe', [1, 2, 3], 'New.App'])
  })

  it('takes its own icon and identity back with its program, when another change came since it was read', async () => {
    const read = prismaTest.vdiApp.findFirst.bind(prismaTest.vdiApp)
    vi.spyOn(prismaTest.vdiApp, 'findFirst').mockImplementationOnce((async (asked: any) => {
      const app = await read(asked)
      await prismaTest.vdiApp.update({ where: { id: 'calc' }, data: { path: 'D:\\other.exe', icon: null, identity: null } })
      return app
    }) as any)
    expect((await change('calc', { path: 'c:\\APPS\\calc.exe' }))[0]).toBe(200)
    const { path, icon, identity } = await row()
    expect([path, icon && Buffer.from(icon).equals(png), identity]).toEqual(['c:\\APPS\\calc.exe', true, 'Calc.App'])
  })
})

describe('deleting an application', () => {
  it('takes it from the servers, with its rights, and closes nobody\'s session', async () => {
    await app('calc')
    await prismaTest.vdiAppEntitlement.create({ data: { id: 'e1', appId: 'calc', vdiUserId: 'alice' } })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp' } })
    expect(await remove('calc')).toEqual([200, { data: { id: 'calc' } }])
    expect(await prismaTest.vdiAppEntitlement.count()).toBe(0)
    await vi.waitFor(() => expect(published()).toEqual([[28601, []]]))
    expect((await prismaTest.vdiSession.findUniqueOrThrow({ where: { id: 's1' } })).endedAt).toBeNull()
    expect(journal()).toEqual([{ action: 'vdi.app.delete', category: 'vdi', resourceType: 'vdi_app', resourceId: 'calc', resourceName: 'calc', details: { poolId: 'p1', poolName: 'sales' } }])
    expect(await refused(remove('calc'))).toEqual([404, 'not_found'])
  })
})

describe('reading the applications of a server', () => {
  const program = (over: Record<string, unknown> = {}) => ({ name: 'Calc', path: CALC.path, args: null, identity: null, icon: null, ...over })

  it('gives its Start menu, icons encoded here, and says which are known, in any capitals, turned off or not', async () => {
    await app('calc', { path: CALC.path.toUpperCase(), enabled: false })
    await app('edit', { path: EDIT.path, args: '-n' })
    m.menu.mockResolvedValue({ status: 'ok', programs: [program({ icon: png.toString('base64'), identity: 'Calc.App' }), program({ name: 'Editor', path: EDIT.path }), program({ name: 'Editor new', path: EDIT.path, args: '-n' })] })
    const [status, { data }] = await menu()
    expect(status).toBe(200)
    expect(data).toEqual([
      { name: 'Calc', path: CALC.path, args: null, identity: 'Calc.App', icon: expect.stringMatching(/^data:image\/png;base64,/), known: true },
      { name: 'Editor', path: EDIT.path, args: null, identity: null, icon: null, known: false },
      { name: 'Editor new', path: EDIT.path, args: '-n', identity: null, icon: null, known: true },
    ])
    expect(data[0].icon).not.toBe(ICON)
    // What it gives can be sent back as it is, but for `known`.
    const { known: _known, ...calc } = data[0]
    expect((await add(calc))[0]).toBe(201)
  })

  it('changes nothing, and writes no audit row', async () => {
    await menu()
    expect(journal()).toEqual([])
    expect(m.publish).not.toHaveBeenCalled()
  })

  it('asks the ready server seen last, then the next one when it does not answer', async () => {
    await changeServer(1, { serverSeenAt: NOW })
    await server(2, { serverSeenAt: new Date(NOW.getTime() + 60_000) })
    await server(3, { state: 'error', serverSeenAt: new Date(NOW.getTime() + 90_000) })
    const asked = () => m.menu.mock.calls.map(([target]) => target.vmid)
    expect((await menu())[0]).toBe(200)
    expect(asked()).toEqual([28602])
    m.menu.mockClear()
    m.menu.mockResolvedValueOnce({ status: 'pending' })
    expect((await menu())[0]).toBe(200)
    expect(asked()).toEqual([28602, 28601])
    m.menu.mockResolvedValue({ status: 'pending' })
    expect(await refused(menu())).toEqual([503, 'server_silent'])
  })

  it('waits for the turn of the server within its 30 seconds, and asks no other after them', async () => {
    await server(2)
    await changeServer(1, { serverSeenAt: NOW })
    const fire = limitInHand()
    let free = () => {}
    const other = inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(resolve => { free = resolve }))
    const asked = refused(menu())
    await vi.waitFor(() => expect(m.pve).toHaveBeenCalled())
    fire()
    expect(await asked).toEqual([503, 'server_silent'])
    expect(m.menu).not.toHaveBeenCalled()
    free()
    await other
  })

  it('needs a ready server', async () => {
    await changeServer(1, { state: 'provisioning' })
    expect(await refused(menu())).toEqual([409, 'no_ready_server'])
  })
})

describe('the rights of an application', () => {
  const give = (body: object, appId = 'calc') => call(rights.POST, 'POST', body, { appId })
  const take = (id: string, appId = 'calc') => call(rights.DELETE, 'DELETE', undefined, { appId }, { id })
  const given = async (appId = 'calc') => (await call(rights.GET, 'GET', undefined, { appId }))[1].data
  beforeEach(async () => { await app('calc'); await app('edit') })

  it('go to a user or a group of a realm, once each, and are of this application only', async () => {
    const [status, { data }] = await give({ vdiUserId: 'alice' })
    expect([status, data]).toEqual([201, expect.objectContaining({ appId: 'calc', vdiUserId: 'alice', realmId: null, groupRef: null })])
    expect((await give({ realmId: 'r-default', groupRef: ' Sales ' }))[0]).toBe(201)
    expect(await refused(give({ vdiUserId: 'alice' }))).toEqual([409, 'already_entitled'])
    expect(await refused(give({ realmId: 'r-default', groupRef: 'Sales' }))).toEqual([409, 'already_entitled'])
    expect(await given()).toEqual([
      { id: data.id, vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'ALICE', realmId: null, realmName: 'corp', realmKind: 'ldap', groupRef: null, createdAt: expect.any(String) },
      expect.objectContaining({ vdiUserId: null, realmId: 'r-default', realmName: 'corp', groupRef: 'Sales' }),
    ])
    expect(await given('edit')).toEqual([])
    expect(await refused(take(data.id, 'edit'))).toEqual([404, 'not_found'])
    expect(await take(data.id)).toEqual([200, { data: { id: data.id } }])
    expect(await given()).toHaveLength(1)
    // Windows has no part in it.
    expect(m.publish).not.toHaveBeenCalled()
  })

  it.each([
    [{}, [400, 'invalid_input']],
    [{ vdiUserId: 'alice', groupRef: 'x' }, [400, 'invalid_input']],
    [{ groupRef: 'x' }, [400, 'invalid_input']],
    [{ vdiUserId: 'mspuser' }, [404, 'user_not_found']],
    [{ realmId: 'r-msp', groupRef: 'x' }, [404, 'realm_not_found']],
  ])('refuse %j', async (body, said) => {
    expect(await refused(give(body))).toEqual(said)
    expect(await prismaTest.vdiAppEntitlement.count()).toBe(0)
  })

  it('are written with their application', async () => {
    const [, { data: { id } }] = await give({ vdiUserId: 'alice' })
    await take(id)
    const about = { category: 'vdi', resourceType: 'vdi_app', resourceId: 'calc', resourceName: 'calc' }
    const right = { poolId: 'p1', poolName: 'sales', entitlementId: id, vdiUserId: 'alice', realmId: null, groupRef: null }
    expect(journal()).toEqual([
      { action: 'vdi.app.entitle', ...about, details: { ...right, userEmail: 'alice@x.test' } },
      { action: 'vdi.app.unentitle', ...about, details: right },
    ])
  })

  it('name in the journal somebody without an email, and nobody for a group', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: '' } })
    await give({ vdiUserId: 'alice' })
    await give({ realmId: 'r-default', groupRef: 'Sales' })
    expect(journal().map((j: any) => j.details.userEmail)).toEqual(['ALICE', null])
  })
})

describe('another tenant', () => {
  const everything = (poolId: string, appId: string) => [
    call(list.GET, 'GET', undefined, { poolId }), call(list.POST, 'POST', { apps: [CALC] }, { poolId }), call(read.POST, 'POST', {}, { poolId }),
    call(one.PATCH, 'PATCH', { enabled: false }, { poolId, appId }), call(one.DELETE, 'DELETE', undefined, { poolId, appId }),
    call(rights.GET, 'GET', undefined, { poolId, appId }), call(rights.POST, 'POST', { vdiUserId: 'mspuser' }, { poolId, appId }), call(rights.DELETE, 'DELETE', undefined, { poolId, appId }, { id: 'e1' }),
  ]

  it('gets a bare 404 everywhere, also through a pool of its own', async () => {
    await app('calc')
    await prismaTest.vdiAppEntitlement.create({ data: { id: 'e1', appId: 'calc', vdiUserId: 'alice' } })
    await pool({ id: 'p-msp', name: 'msp', tenantId: 'msp', type: 'apps' })
    access.user = { id: 'eve', tenantId: 'msp' }
    for (const asked of await Promise.all(everything('p1', 'calc'))) expect(asked).toEqual([404, { error: 'not_found' }])
    for (const asked of (await Promise.all(everything('p-msp', 'calc'))).slice(3)) expect(asked).toEqual([404, { error: 'not_found' }])
    expect(await prismaTest.vdiApp.findMany()).toEqual([expect.objectContaining({ id: 'calc', enabled: true })])
    expect(await prismaTest.vdiAppEntitlement.count()).toBe(1)
    for (const asked of [m.menu, m.programs, m.publish]) expect(asked).not.toHaveBeenCalled()
  })
})
