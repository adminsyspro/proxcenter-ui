/**
 * roadmap#285: an admin gives a desktop to a user. Only one that its user could
 * open: a desktop is prepared for RDP before its first user, or never.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, guests, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async (_: any) => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => ({ ...(await io<typeof import('@/lib/vdi/guard')>()), requireVdiManage: async () => ({ denied: null, user: access.user }) }))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests, withoutVm: async () => [] }))

const desktops = await import('../pools/[poolId]/desktops/route')

const PREPARED = { rdpCertFingerprint: `sha256:${'ab:'.repeat(31)}ab`, machineSid: 'S-1-5-21-1-2-3' }
const row = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
async function assign() {
  const res = await callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: { action: 'assign', desktopId: 'd1', vdiUserId: 'alice' } })
  return [res.status, (await res.json()).error]
}

beforeEach(async () => {
  auditMock.mockClear()
  await resetVdi()
})

describe('assigning a desktop to a user', () => {
  it('takes one that is free and prepared, and journals it', async () => {
    await pool()
    await desktop('d1', 28601, 'ready', PREPARED)
    expect(await assign()).toEqual([200, undefined])
    expect(await row()).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
    expect(auditMock.mock.calls.map(c => c[0].action)).toEqual(['vdi.desktop.assign'])
  })

  it('names in the journal a user without an email', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: '' } })
    await pool()
    await desktop('d1', 28601, 'ready', PREPARED)
    expect(await assign()).toEqual([200, undefined])
    expect(auditMock.mock.calls[0][0].details).toMatchObject({ vdiUserId: 'alice', userEmail: 'ALICE' })
  })

  it.each([
    ['never prepared', {}, {}],
    ['whose preparation did not finish', {}, { ...PREPARED, prepStep: 'verify' }],
    ['of a pool made before RDP', { protocols: [] }, {}],
    ['of a pool that stopped offering RDP', { protocols: [] }, PREPARED],
  ])('refuses one %s with 409 desktop_not_prepared, and leaves it as it was', async (_what, ofPool, ofDesktop) => {
    await pool(ofPool)
    await desktop('d1', 28601, 'ready', ofDesktop)
    const before = await row()
    expect(await assign()).toEqual([409, 'desktop_not_prepared'])
    expect(await row()).toEqual(before)
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('says of one that is not free that it is not, prepared or not', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { ...PREPARED, assignedVdiUserId: 'bob' })
    expect(await assign()).toEqual([409, 'not_ready'])
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'provisioning', assignedVdiUserId: null, rdpCertFingerprint: null, prepStep: 'boot' } })
    expect(await assign()).toEqual([409, 'not_ready'])
  })
})
