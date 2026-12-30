/**
 * roadmap#285: the update of a pool to another version of its template, as its
 * administrator asks for it or cancels it. How it goes is in lib/vdi/poolUpdate.db.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

import { access, desktop, NOW, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async (_: any) => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))

const route = await import('../pools/[poolId]/update/route')
const desktops = await import('../pools/[poolId]/desktops/route')

const answer = async (res: Response) => [res.status, await res.json()]
const ask = async (body: unknown = { buildId: 'b2' }, poolId = 'p1') => answer(await callRoute(route.POST as any, { params: { poolId }, body: body as any }))
const cancel = async (poolId = 'p1') => answer(await callRoute(route.DELETE as any, { method: 'DELETE', params: { poolId } }))
const updates = () => prismaTest.vdiPoolUpdate.findMany({ orderBy: { createdAt: 'asc' } })
const none = async () => { await prismaTest.vdiPoolUpdate.deleteMany({}); await prismaTest.vdiTemplateBuild.deleteMany({}); await prismaTest.vdiTemplate.deleteMany({}) }
const APPS = { type: 'apps', minSize: 3, maxSize: 3, spareCount: 0, sessionsPerServer: 10 }

beforeEach(async () => {
  await resetVdi()
  await none()
  auditMock.mockClear()
  await makeBuild({ id: 'b1', step: 'done', vmid: 501 })
  await makeBuild({ id: 'b2', templateId: 'b1', version: 2, step: 'done', vmid: 502 })
})
afterAll(async () => { await prismaTest.vdiPool.deleteMany({}); await none() })

describe('POST /api/v1/vdi/pools/[poolId]/update', () => {
  it('starts at once, and journals it', async () => {
    await pool({ templateVmid: 501 })
    expect(await ask()).toMatchObject([201, { data: { state: 'scheduled', version: 2 } }])
    const [u] = await updates()
    expect(u).toMatchObject({ poolId: 'p1', buildId: 'b2', version: 2, fromVersion: 1, fromVmid: 501, sessions: 'wait', keepOpen: 0, locale: 'en', createdBy: 'admin', total: null })
    expect(Math.abs(u.startAt.getTime() - Date.now())).toBeLessThan(60_000)
    // The pool clones the version it has until then.
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.templateVmid).toBe(501)
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'vdi.pool.version', resourceId: 'p1', details: expect.objectContaining({ phase: 'scheduled', version: 2, fromVersion: 1 }) }))
  })

  it('is told in the list of the pools, with nothing of what their desktops hold', async () => {
    const list = await import('../pools/route')
    const read = async () => (await (await callRoute(list.GET as any)).json()).data[0]
    await pool({ templateVmid: 501 })
    await desktop('d1', 601, 'ready', { templateVmid: 501, windowsPasswordEnc: 'secret' })
    expect((await read()).update).toBeNull()
    await ask()
    expect((await read()).update).toMatchObject({ state: 'scheduled', version: 2, fromVersion: 1 })
    expect(JSON.stringify(await read())).not.toMatch(/secret|"desktops"/)
    await cancel()
    expect((await read()).update).toBeNull()
  })

  it('takes a date, and for servers what becomes of the sessions and how many stay open', async () => {
    await pool({ templateVmid: 501, ...APPS })
    const startAt = new Date(Date.now() + 3 * 3_600_000)
    expect((await ask({ buildId: 'b2', startAt: startAt.toISOString(), sessions: 'close', keepOpen: 1, locale: 'fr' }))[0]).toBe(201)
    expect((await updates())[0]).toMatchObject({ startAt, sessions: 'close', keepOpen: 1, locale: 'fr' })
  })

  it('keeps all the servers but one open unless it is told otherwise, and knows its languages', async () => {
    await pool({ templateVmid: 501, ...APPS })
    expect((await ask({ buildId: 'b2', locale: 'xx' }))[0]).toBe(201)
    expect((await updates())[0]).toMatchObject({ keepOpen: 2, sessions: 'wait', locale: 'en' })
  })

  it('is one at a time in a pool, and may be asked again once it is over', async () => {
    await pool({ templateVmid: 501 })
    await ask()
    expect(await ask()).toEqual([409, { error: 'update_exists' }])
    expect(await cancel()).toEqual([200, { data: { cancelled: true } }])
    expect((await ask())[0]).toBe(201)
    expect((await updates()).map(u => u.state).sort()).toEqual(['cancelled', 'scheduled'])
  })

  it('ends one that was stopped halfway: the version is the one of the pool, but not of its desktops', async () => {
    await pool({ templateVmid: 502 })
    expect(await ask()).toEqual([409, { error: 'version_current' }])
    await desktop('d1', 601, 'assigned', { templateVmid: 501, assignedVdiUserId: 'alice' })
    expect(await ask()).toEqual([409, { error: 'version_current' }])
    await desktop('d2', 602, 'ready', { templateVmid: 501 })
    expect((await ask())[0]).toBe(201)
  })

  describe('refuses', () => {
    const refused = async (code: number, error: string, body?: unknown, poolId?: string) => {
      expect(await ask(body, poolId)).toMatchObject([code, { error }])
      expect(await updates()).toEqual([])
      expect(auditMock).not.toHaveBeenCalled()
    }

    it.each([
      [{}], [null], [{ buildId: 'b2', startAt: 'tomorrow' }], [{ buildId: 'b2', startAt: '2099-01-01T00:00:00Z' }], [{ buildId: 'b2', sessions: 'close' }], [{ buildId: 'b2', keepOpen: 1 }], [{ buildId: 'b2', odd: 1 }],
    ])('%j for a pool of desktops', async body => {
      await pool({ templateVmid: 501 })
      await refused(400, 'invalid_input', body)
    })

    it('to keep every server open: none could be replaced', async () => {
      await pool({ templateVmid: 501, ...APPS })
      await refused(400, 'invalid_input', { buildId: 'b2', keepOpen: 3 })
    })

    it('a version of another template, one that is not ready, and one that does not exist', async () => {
      await pool({ templateVmid: 501 })
      await makeBuild({ id: 'x1', step: 'done', vmid: 509 })
      await makeBuild({ id: 'b3', templateId: 'b1', version: 3, step: 'deleting', vmid: 503 })
      await refused(400, 'version_other_template', { buildId: 'x1' })
      await refused(409, 'template_not_ready', { buildId: 'b3' })
      await refused(404, 'not_found', { buildId: 'nope' })
    })

    it('a pool whose template was made by hand, one that is being deleted, and one of another tenant', async () => {
      await pool({ templateVmid: 28600 })
      await refused(400, 'version_other_template')
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { templateVmid: 501, deletingAt: NOW } })
      await refused(409, 'pool_deleting')
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { deletingAt: null } })
      access.user = { id: 'mspadmin', tenantId: 'msp' }
      await refused(404, 'not_found')
      expect((await cancel())[0]).toBe(404)
    })

    it('without the right', async () => {
      await pool({ templateVmid: 501 })
      for (const call of [ask, cancel]) {
        access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
        expect((await call())[0]).toBe(403)
      }
    })
  })
})

describe('DELETE /api/v1/vdi/pools/[poolId]/update', () => {
  it('opens again the servers it had closed, not those an administrator had', async () => {
    await pool({ templateVmid: 501, ...APPS })
    await ask()
    const [u] = await updates()
    await prismaTest.vdiPoolUpdate.update({ where: { id: u.id }, data: { state: 'running', startedAt: NOW, total: 3 } })
    await desktop('d1', 601, 'ready', { templateVmid: 501, maintenanceAt: NOW, updateId: u.id, signOutAt: NOW })
    await desktop('d2', 602, 'ready', { templateVmid: 501, maintenanceAt: NOW, signOutAt: NOW })
    auditMock.mockClear()
    expect((await cancel())[0]).toBe(200)
    expect((await prismaTest.vdiDesktop.findMany({ orderBy: { id: 'asc' } })).map(d => [d.maintenanceAt, d.updateId, d.signOutAt])).toEqual([[null, null, null], [NOW, null, null]])
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ details: expect.objectContaining({ phase: 'cancelled', version: 2 }) }))
    expect(await cancel()).toEqual([409, { error: 'no_update' }])
  })

  it('is how a server the update closed is opened again', async () => {
    await pool({ templateVmid: 501, ...APPS })
    await desktop('d1', 601, 'ready', { templateVmid: 501, maintenanceAt: NOW, updateId: 'u1' })
    const res = await answer(await callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: { action: 'maintenance', desktopId: 'd1', on: false } as any }))
    expect(res).toMatchObject([409, { error: 'server_updating' }])
  })
})
