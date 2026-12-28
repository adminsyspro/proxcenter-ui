/**
 * roadmap#285: giving the applications of a pool to its servers. Rows are real,
 * Proxmox and Windows are faked. What the reconciler does with it is in
 * appsServers.db.test.ts, what the routes do in appsRoutes.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

const m = vi.hoisted(() => ({
  pve: vi.fn<(...a: any[]) => Promise<any>>(),
  publish: vi.fn<(...a: any[]) => Promise<any>>(),
  tenants: [] as (string | undefined)[],
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('./reconcilerRuntime', () => ({ readGuests: async () => null, guestOnPve: async () => null }))
vi.mock('@/lib/connections/getConnection', async () => {
  const { backgroundTenantId } = await import('@/lib/tenant/background')
  return { getConnectionById: async (id: string) => { m.tenants.push(backgroundTenantId()); return { id } } }
})
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pve }))
vi.mock('./windowsGuest', async io => ({ ...(await io<typeof import('./windowsGuest')>()), publishApps: m.publish }))

const { appDigest, holds } = await import('./apps')
const { publishDue, publishTo } = await import('./appPublish')
const { publishNow } = await import('./serverActions')
const { _agentTurns, inAgentTurn } = await import('./agentTurns')

const NOW = new Date('2026-12-28T10:00:00Z')
const MIN = 60_000
const after = (minutes: number) => new Date(NOW.getTime() + minutes * MIN)
const POOL = { id: 'p1' }
const INFO = { sessions: [], trialDays: 90, roleInService: true, overridden: [], welcomeMessage: false }
const took = (...missing: string[]) => ({ ok: true as const, missing })
const LOST = { ok: false as const, detail: 'agent_silent' }
type Sent = { alias: string; name: string; path: string; args: string | null }[]

const alias = (n: number) => `pxc-00000000000${n}`
const app = (n: number, over: Record<string, unknown> = {}) => prismaTest.vdiApp.create({ data: { id: `a${n}`, poolId: 'p1', alias: alias(n), name: `App ${n}`, path: `C:\\apps\\${n}.exe`, ...over } })
const changeApp = (n: number, data: Record<string, unknown>) => prismaTest.vdiApp.update({ where: { id: `a${n}` }, data })
const server = (n = 1, over: Record<string, unknown> = {}) => prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid: 28600 + n, node: 'pve1', name: `srv-${n}`, state: 'ready', serverInfo: INFO, ...over } })
const row = (n = 1) => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: `d${n}` } })
/** The applications of the pool that a server holds as they are now, by number. */
const held = async (n = 1) => {
  const [on, apps] = await Promise.all([row(n), prismaTest.vdiApp.findMany({ orderBy: { id: 'asc' } })])
  return apps.filter(a => holds(on, a)).map(a => Number(a.id.slice(1)))
}
const due = async (n = 1, now = NOW) => publishDue(await row(n), await prismaTest.vdiApp.findMany({ where: { enabled: true } }), now)
/** One publication on d1; what it sent, and whether it failed. */
async function publish(answer: (sent: Sent) => unknown = () => took(), now = NOW) {
  const ask = vi.fn(async (sent: Sent, _revision: number) => answer(sent) as Awaited<ReturnType<Parameters<typeof publishTo>[2]>>)
  const failure = await publishTo(POOL, await row(), ask, () => now).then(() => null, e => e.message)
  return { sent: ask.mock.calls.map(([apps]) => apps.map(a => a.alias)), revision: ask.mock.calls[0]?.[1], failure }
}

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.tenants.length = 0
  m.pve.mockReset().mockImplementation(async (_c, path: string) => ({ name: `srv-${Number(/qemu\/(\d+)/.exec(path)![1]) - 28600}`, status: 'running' }))
  m.publish.mockReset().mockResolvedValue(took())
  await truncate(['vdi_pools', 'vdi_users', 'vdi_realms'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiPool.create({ data: { id: 'p1', tenantId: 't1', connectionId: 'c1', name: 'office', type: 'apps', templateVmid: 28600, templateNode: 'pve1', namePattern: 'srv-{n}', minSize: 0, maxSize: 9, spareCount: 0 } })
})

describe('publishDue', () => {
  const calc = { alias: alias(1), name: 'Calc', path: 'C:\\calc.exe', args: null }
  const entry = (present = true) => ({ digest: appDigest(calc), present })
  const on = (publishedApps: any, appsWrittenAt: Date | null = NOW) => ({ publishedApps, appsWrittenAt })

  it('is true of a server never published, with nothing to publish too: its template may have been one of ours', () => {
    expect(publishDue(on(null, null), [calc], NOW)).toBe(true)
    expect(publishDue(on(null, null), [], NOW)).toBe(true)
  })

  it('is false for an hour once it holds the list, then true', () => {
    for (const [stored, apps] of [[{ [calc.alias]: entry() }, [calc]], [{}, []], [{ [calc.alias]: entry(), written: 7 }, [calc]], [{ written: 7 }, []]] as const) {
      expect(publishDue(on(stored), [...apps], after(59))).toBe(false)
      expect(publishDue(on(stored), [...apps], after(60))).toBe(true)
    }
  })

  it('is false for 10 minutes when a program is missing, then true', () => {
    const stored = on({ [calc.alias]: entry(false) })
    expect(publishDue(stored, [calc], after(9))).toBe(false)
    expect(publishDue(stored, [calc], after(10))).toBe(true)
  })

  it('is true at once while an attempt is under way, or when nobody knows what became of it', () => {
    expect(publishDue(on({ [calc.alias]: entry(), attempt: 7 }), [calc], NOW)).toBe(true)
    expect(publishDue(on({ attempt: 7 }), [], NOW)).toBe(true)
  })

  it('is true at once for a change, an application too many or one that lacks', () => {
    const stored = on({ [calc.alias]: entry() })
    for (const over of [{ path: 'C:\\other.exe' }, { args: '-n' }, { name: 'Other' }]) expect(publishDue(stored, [{ ...calc, ...over }], NOW)).toBe(true)
    expect(publishDue(stored, [], NOW)).toBe(true)
    expect(publishDue(stored, [calc, { ...calc, alias: alias(2) }], NOW)).toBe(true)
    expect(publishDue(stored, [{ ...calc, alias: alias(2) }], NOW)).toBe(true)
  })
})

describe('publishTo', () => {
  it('sends the enabled applications, and keeps which were taken and found', async () => {
    await app(1, { args: '-n' }); await app(2); await app(3, { enabled: false }); await server()
    let sent: Sent = []
    await publish(apps => { sent = apps; return took(alias(2)) })
    expect(sent.toSorted((a, b) => a.alias.localeCompare(b.alias))).toEqual([
      { alias: alias(1), name: 'App 1', path: 'C:\\apps\\1.exe', args: '-n' },
      { alias: alias(2), name: 'App 2', path: 'C:\\apps\\2.exe', args: null },
    ])
    const { publishedApps, appsWrittenAt } = await row()
    expect(publishedApps).toEqual({
      [alias(1)]: { digest: appDigest({ name: 'App 1', path: 'C:\\apps\\1.exe', args: '-n' }), present: true },
      [alias(2)]: { digest: appDigest({ name: 'App 2', path: 'C:\\apps\\2.exe', args: null }), present: false },
      written: expect.any(Number),
    })
    expect(appsWrittenAt).toEqual(NOW)
    expect(await held()).toEqual([1])
  })

  it('asks nothing of a server that another publication has just served', async () => {
    await app(1); await server()
    expect((await publish()).sent).toHaveLength(1)
    expect((await publish()).sent).toEqual([])
    expect((await publish(undefined, after(60))).sent).toHaveLength(1)
  })

  it.each([
    ['its answer is lost', () => LOST, 'agent_silent'],
    ['Proxmox fails under it', () => { throw new Error('PVE 595') }, 'PVE 595'],
  ])('holds only what the change left alone when %s: the new list may be there or not', async (_what, answer, said) => {
    await app(1); await app(2); await app(3); await server()
    await publish()
    await changeApp(2, { path: 'C:\\apps\\new.exe' }); await changeApp(3, { enabled: false }); await app(4)
    expect((await publish(answer)).failure).toBe(said)
    expect(await held()).toEqual([1])
    expect(await due()).toBe(true)
    // Put back as they were: Windows may have the other version all the same.
    await changeApp(2, { path: 'C:\\apps\\2.exe' }); await changeApp(3, { enabled: true })
    expect(await held()).toEqual([1])
    expect((await publish()).failure).toBeNull()
    expect(await held()).toEqual([1, 2, 3, 4])
    expect(await due()).toBe(false)
  })

  it('is in doubt already while Windows is asked', async () => {
    await app(1); await app(2); await server()
    await publish()
    await changeApp(1, { args: '-x' })
    let during: number[] = []
    await publish(async () => { await changeApp(1, { args: null }); during = await held(); await changeApp(1, { args: '-x' }); return took() })
    expect(during).toEqual([2])
    expect(await held()).toEqual([1, 2])
  })

  it('writes nothing on a server being destroyed, nor on one that is gone', async () => {
    await app(1); await server(1, { state: 'deleting' })
    expect(await publish()).toMatchObject({ sent: [], failure: null })
    const read = await row()
    await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
    const ask = vi.fn(async () => took())
    await publishTo(POOL, read, ask)
    expect(ask).not.toHaveBeenCalled()
  })

  it('gives way to a deletion that comes meanwhile', async () => {
    await app(1); await server()
    expect((await publish(async () => { await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'deleting' } }); return took() })).failure).toBeNull()
    expect(await row()).toMatchObject({ state: 'deleting', appsWrittenAt: null })
    expect(await held()).toEqual([])
  })

  it('gives each attempt a number from the clock of the database, above the one before', async () => {
    await app(1); await server()
    const [{ ms }] = await prismaTest.$queryRaw<{ ms: number }[]>`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`
    const revisions = [(await publish(() => LOST)).revision, (await publish()).revision, (await publish(undefined, after(60))).revision]
    expect(revisions.every(Number.isSafeInteger)).toBe(true)
    expect(revisions[0]).toBeGreaterThanOrEqual(Math.floor(ms))
    expect(revisions[0]).toBeLessThan(ms + 10 * MIN)
    expect(revisions[1]).toBeGreaterThan(revisions[0]!)
    expect(revisions[2]).toBeGreaterThan(revisions[1]!)
  })

  it.each(['attempt', 'written'])('goes up within one millisecond, or when the clock went back a little, after one that is %s', async kept => {
    await app(1); await server()
    // Ahead of the clock, as the last number is in both cases.
    const last = Date.now() + 30 * MIN
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { publishedApps: { [kept]: last } } })
    expect((await publish(() => LOST)).revision).toBe(last + 1)
    expect((await publish()).revision).toBe(last + 2)
    expect((await publish(undefined, after(60))).revision).toBe(last + 3)
    expect(await held()).toEqual([1])
  })

  // Its script gave way in Windows, or ran before the newer one: either way the newer list is there.
  it.each([
    ['it was done', () => took()],
    ['it gave way to the newer list', () => ({ ok: false as const, detail: 'order: newer_list 0x80131501' })],
    ['its answer is lost', () => LOST],
    ['Proxmox failed under it', () => { throw new Error('PVE 595') }],
  ])('keeps what a newer attempt confirmed when an older one ends after it: %s', async (_what, end) => {
    await app(1); await app(2); await server()
    let confirmed: unknown
    await publish(async () => {
      await changeApp(1, { path: 'C:\\apps\\new.exe' })
      expect((await publish()).failure).toBeNull()
      confirmed = await row()
      return end()
    })
    expect(await row()).toEqual(confirmed)
    expect(await held()).toEqual([1, 2])
    expect(await due()).toBe(false)
  })

  it('leaves a newer attempt in doubt when an older one ends during it', async () => {
    await app(1); await app(2); await server()
    let free = () => {}
    const older = publish(() => new Promise(resolve => { free = () => resolve(took()) }))
    await vi.waitFor(async () => expect((await row()).publishedApps).toEqual({ attempt: expect.any(Number) }))
    await changeApp(1, { path: 'C:\\apps\\new.exe' })
    await publish(async () => { free(); await older; expect(await held()).toEqual([]); return LOST })
    expect(await held()).toEqual([])
    expect(await due()).toBe(true)
  })

  it('looks done to nobody when Windows gave way to a newer list, and is tried again', async () => {
    await app(1); await server()
    expect((await publish(() => ({ ok: false, detail: 'order: newer_list 0x80131501' }))).failure).toBe('order: newer_list 0x80131501')
    expect(await held()).toEqual([])
    expect(await due()).toBe(true)
    expect((await publish()).failure).toBeNull()
    expect(await held()).toEqual([1])
  })

  it('says why it failed, whatever the database is at by then', async () => {
    await app(1); await server()
    const failing = () => vi.spyOn(prismaTest, '$transaction').mockRejectedValue(new Error('no database'))
    expect((await publish(() => { failing(); throw new Error('PVE 595') })).failure).toBe('PVE 595')
    vi.restoreAllMocks()
    // Done in Windows, and nobody knows it.
    expect((await publish(() => { failing(); return took() })).failure).toBe('no database')
    vi.restoreAllMocks()
    expect(await held()).toEqual([])
    expect(await due()).toBe(true)
  })
})

describe('publishNow', () => {
  const sentTo = () => m.publish.mock.calls.map(([target]) => target.vmid).toSorted()
  /** It is not waited for: until it has gone through every turn. */
  const settled = () => vi.waitFor(async () => { expect(_agentTurns()).toBe(0); expect(await held()).toEqual([1]) })

  it('reaches every ready server whose role was seen, under the tenant of the pool, and no other', async () => {
    await app(1)
    await server(1)
    await server(2, { maintenanceAt: NOW })
    await server(3, { serverInfo: { ...INFO, roleInService: false } })
    await server(4, { serverInfo: undefined })
    for (const [n, state] of [[5, 'provisioning'], [6, 'error'], [7, 'deleting']] as const) await server(n, { state })
    expect(publishNow('p1')).toBeUndefined()
    await settled()
    await vi.waitFor(async () => expect(await held(2)).toEqual([1]))
    expect(sentTo()).toEqual([28601, 28602])
    expect(m.tenants).toEqual(['t1', 't1'])
    expect((await row(4)).publishedApps).toBeNull()
  })

  it('ends with the last of two changes in a row, whatever the first one was at', async () => {
    await app(1); await server()
    let free = () => {}
    m.publish.mockImplementationOnce(() => new Promise(resolve => { free = () => resolve(took()) }))
    publishNow('p1')
    await vi.waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    await changeApp(1, { path: 'C:\\apps\\last.exe' })
    publishNow('p1')
    free()
    await settled()
    expect(m.publish).toHaveBeenCalledTimes(2)
    expect(m.publish.mock.calls[1][1].apps).toEqual([expect.objectContaining({ path: 'C:\\apps\\last.exe' })])
  })

  it('reads the applications in the turn of the server, not before', async () => {
    await app(1); await server()
    let free = () => {}
    const other = inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(resolve => { free = resolve }))
    publishNow('p1')
    await vi.waitFor(() => expect(m.pve).toHaveBeenCalled())
    await changeApp(1, { args: '-late' })
    free()
    await other
    await settled()
    expect(m.publish.mock.calls.map(([, { apps }]) => apps[0].args)).toEqual(['-late'])
  })

  it('fails for one server only, and says so without a path', async () => {
    await app(1); await server(1); await server(2); await server(3)
    m.publish.mockImplementation(async ({ vmid }) => { if (vmid === 28603) throw new Error('PVE 595'); return vmid === 28602 ? LOST : took() })
    publishNow('p1')
    await settled()
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(2))
    const said = vi.mocked(console.error).mock.calls.flat().join('\n')
    expect(said).toMatch(/d2[^\n]*agent_silent/)
    expect(said).toMatch(/d3[^\n]*PVE 595/)
    expect(said).not.toContain('apps\\')
  })

  it('says once that a server did not answer within its 30 seconds', async () => {
    await app(1); await server()
    const real = AbortSignal.timeout.bind(AbortSignal)
    const hand = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 30_000 ? hand.signal : real(ms)))
    m.publish.mockImplementation((_t, _i, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
    publishNow('p1')
    await vi.waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    hand.abort(new DOMException('too long', 'TimeoutError'))
    await vi.waitFor(() => expect(_agentTurns()).toBe(0))
    await new Promise(r => setTimeout(r, 50))
    expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(/d1.*too long/)]])
    expect(await held()).toEqual([])
  })

  it('never rejects unhandled, for a pool that is gone or a database that fails', async () => {
    publishNow('ghost')
    vi.spyOn(prismaTest.vdiPool, 'findFirst').mockRejectedValue(new Error('no database'))
    publishNow('p1')
    await vi.waitFor(() => expect(vi.mocked(console.error).mock.calls.flat().join()).toContain('no database'))
  })
})
