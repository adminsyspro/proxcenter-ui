import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import type { BrokerGranted } from './guard'

const { licenseMock } = vi.hoisted(() => ({ licenseMock: vi.fn(async (_: string) => true) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: licenseMock }))

process.env.VDI_BROKER_INTERNAL_TOKEN = 'tok-internal'

const { isGranted, requireBrokerCall, _resetGuard } = await import('./guard')
const { _resetRateLimits } = await import('./rateLimit')

function identity(over: Record<string, unknown> = {}, raw?: string): string {
  return raw ?? Buffer.from(JSON.stringify({ portalId: 'portal1', usr: { realm: 'r1', sub: 'u1' }, ip: '203.0.113.7', ua: 'UA', ...over })).toString('base64url')
}
function req(h: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/broker/v1/x', {
    method: 'POST',
    headers: { 'x-pxc-broker-token': 'tok-internal', 'x-pxc-broker-identity': identity(), ...h },
  })
}
const opts = { user: true } as const

async function granted(r: Request, o: Parameters<typeof requireBrokerCall>[1]): Promise<BrokerGranted> {
  const res = await requireBrokerCall(r, o)
  if (!('call' in res)) throw new Error('denied')
  return res
}

async function denied(r: Request, o: Parameters<typeof requireBrokerCall>[1] = opts) {
  const res = await requireBrokerCall(r, o)
  expect(res.denied).not.toBeNull()
  return res.denied as Response
}

beforeEach(async () => {
  vi.useRealTimers()
  vi.clearAllMocks()
  licenseMock.mockResolvedValue(true)
  _resetGuard()
  _resetRateLimits()
  await truncate(['vdi_users', 'vdi_realms', 'vdi_portals'])
  await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'p1', publicKey: 'k' } })
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'vu1', realmId: 'r1', tenantId: 'default', subject: 'u1', email: 'a@x', groups: ['G1', 'g2'] } })
  await prismaTest.vdiPortalRealm.create({ data: { portalId: 'portal1', realmId: 'r1' } })
})

describe('requireBrokerCall: a browser session that was signed out', () => {
  const as = (session?: unknown) => req({ 'x-pxc-broker-identity': identity({ usr: { realm: 'r1', sub: 'u1', session } }) })
  beforeEach(() => prismaTest.vdiSignedOutSession.create({ data: { id: 'gone', vdiUserId: 'vu1', expiresAt: new Date(Date.now() + 60_000) } }))

  it('is 401 not_resolved, and no other session of the same user is', async () => {
    const res = await denied(as('gone'))
    expect([res.status, await res.json()]).toEqual([401, { error: 'not_resolved' }])
    expect((await granted(as('open'), opts)).call.usr).toEqual({ realm: 'r1', sub: 'u1', session: 'open' })
    await granted(as(), opts)
  })

  it('may still end what it had, and be journaled', async () => {
    await granted(as('gone'), { user: true, signedOut: true })
    await granted(as('gone'), { user: false })
  })

  it('is refused under a name that is no string', async () => {
    for (const session of [7, '', null]) expect((await denied(as(session))).status).toBe(401)
  })
})

describe('requireBrokerCall: access', () => {
  it('answers 404 without the internal token, or with a wrong one', async () => {
    expect((await denied(req({ 'x-pxc-broker-token': '' }))).status).toBe(404)
    expect((await denied(req({ 'x-pxc-broker-token': 'tok-internal-x' }))).status).toBe(404)
    const bare = new Request('http://localhost/x', { headers: { 'x-pxc-broker-identity': identity() } })
    expect((await denied(bare)).status).toBe(404)
  })

  it('refuses a malformed identity header without throwing', async () => {
    for (const bad of ['!!!', Buffer.from('not json').toString('base64url'), Buffer.from('[]').toString('base64url'),
      identity({ portalId: 7 }), identity({ portalId: '' }), identity({ ip: 3 }), identity({ usr: { realm: 'r1' } })]) {
      const res = await denied(req({ 'x-pxc-broker-identity': bad }))
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unknown_portal' })
    }
    const missing = new Request('http://localhost/x', { headers: { 'x-pxc-broker-token': 'tok-internal' } })
    expect((await denied(missing)).status).toBe(401)
  })

  it('answers 401 unknown_portal for an unknown or disabled portal', async () => {
    const r1 = await denied(req({ 'x-pxc-broker-identity': identity({ portalId: 'nope' }) }))
    expect(r1.status).toBe(401)
    expect(await r1.json()).toEqual({ error: 'unknown_portal' })
    await prismaTest.vdiPortal.update({ where: { id: 'portal1' }, data: { enabled: false } })
    expect((await denied(req())).status).toBe(401)
  })

  it('answers 403 feature_required when the licence is not resolved, without reading a user', async () => {
    licenseMock.mockResolvedValue(false)
    const spy = vi.spyOn(prismaTest.vdiUser, 'findUnique')
    const res = await denied(req())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'feature_required' })
    expect(spy).not.toHaveBeenCalled()
    licenseMock.mockRejectedValue(new Error('boom'))
    expect((await denied(req())).status).toBe(403)
    spy.mockRestore()
  })

  it('lets an unlicensed call through only when the route asks for it, and says so', async () => {
    licenseMock.mockResolvedValue(false)
    const res = await granted(req(), { user: false, allowUnlicensed: true })
    expect(res.licensed).toBe(false)
    licenseMock.mockResolvedValue(true)
    expect((await granted(req(), { user: false, allowUnlicensed: true })).licensed).toBe(true)
    expect((await granted(req(), opts)).licensed).toBe(true)
  })

  it('still refuses a bad internal token or an unknown portal with allowUnlicensed', async () => {
    licenseMock.mockResolvedValue(false)
    const o = { user: false, allowUnlicensed: true } as const
    expect((await denied(req({ 'x-pxc-broker-token': 'wrong' }), o)).status).toBe(404)
    expect((await denied(req({ 'x-pxc-broker-identity': identity({ portalId: 'nope' }) }), o)).status).toBe(401)
    await prismaTest.vdiPortal.update({ where: { id: 'portal1' }, data: { enabled: false } })
    expect((await denied(req(), o)).status).toBe(401)
  })

  it('rejects allowUnlicensed on a route that acts for a user or has a limit', async () => {
    licenseMock.mockResolvedValue(false)
    // @ts-expect-error allowUnlicensed is only valid with user: false and no limit
    const a = await denied(req(), { user: true, allowUnlicensed: true })
    expect(a.status).toBe(500)
    // @ts-expect-error allowUnlicensed is only valid with user: false and no limit
    const b = await denied(req(), { user: false, allowUnlicensed: true, limit: 'connect' })
    expect(b.status).toBe(500)
  })

  it('isGranted tells a granted call from a refusal', async () => {
    expect(isGranted(await requireBrokerCall(req(), opts))).toBe(true)
    expect(isGranted(await requireBrokerCall(req({ 'x-pxc-broker-token': 'x' }), opts))).toBe(false)
  })

  it('returns the call, the principal (with its realm) and the user, groups from the stored VdiUser', async () => {
    const res = await granted(req(), opts)
    expect(res.call).toEqual({ portalId: 'portal1', ip: '203.0.113.7', ua: 'UA', usr: { realm: 'r1', sub: 'u1' }, version: null })
    expect(res.principal).toEqual({ vdiUserId: 'vu1', tenantId: 'default', realmId: 'r1', groups: ['G1', 'g2'] })
    expect(res.vdiUser?.id).toBe('vu1')
  })

  it('does not look at the user when the route does not need one', async () => {
    const res = await granted(req({ 'x-pxc-broker-identity': identity({ usr: null }) }), { user: false })
    expect(res.principal).toBeNull()
    expect(res.vdiUser).toBeNull()
    expect(res.call.usr).toBeNull()
  })

  it('answers 401 not_resolved for an unknown sub, an unknown realm or no usr claim', async () => {
    for (const usr of [{ realm: 'r1', sub: 'ghost' }, { realm: 'nope', sub: 'u1' }, null]) {
      const res = await denied(req({ 'x-pxc-broker-identity': identity({ usr }) }))
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'not_resolved' })
    }
  })

  it('answers 403 user_disabled for a disabled VdiUser', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'vu1' }, data: { disabled: true } })
    const res = await denied(req())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'user_disabled' })
  })

  it('answers 403 user_disabled for a disabled realm', async () => {
    await prismaTest.vdiRealm.update({ where: { id: 'r1' }, data: { enabled: false } })
    const res = await denied(req())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'user_disabled' })
  })
})

describe('requireBrokerCall: realms of the portal', () => {
  const routes = [{ user: true }, { user: false }, { user: false, allowUnlicensed: true }] as const
  const detach = () => prismaTest.vdiPortalRealm.deleteMany({})

  it('answers 403 realm_not_served for a realm not attached to the portal, on every kind of route', async () => {
    await prismaTest.vdiPortal.create({ data: { id: 'portal2', name: 'p2', publicKey: 'k' } })
    for (const o of routes) {
      const res = await denied(req({ 'x-pxc-broker-identity': identity({ portalId: 'portal2' }) }), o)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'realm_not_served' })
      expect((await requireBrokerCall(req(), o)).denied).toBeNull()
    }
  })

  it('says it before the state of the realm or whether the user exists', async () => {
    await detach()
    await prismaTest.vdiRealm.update({ where: { id: 'r1' }, data: { enabled: false } })
    expect(await (await denied(req())).json()).toEqual({ error: 'realm_not_served' })
    const ghost = req({ 'x-pxc-broker-identity': identity({ usr: { realm: 'r1', sub: 'ghost' } }) })
    expect(await (await denied(ghost)).json()).toEqual({ error: 'realm_not_served' })
  })

  it('keeps 401 not_resolved for an unknown realm, on every kind of route', async () => {
    for (const o of routes) {
      const res = await denied(req({ 'x-pxc-broker-identity': identity({ usr: { realm: 'nope', sub: 'u1' } }) }), o)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'not_resolved' })
    }
  })

  it('lets a call without usr through for a portal with no realm', async () => {
    await detach()
    const res = await granted(req({ 'x-pxc-broker-identity': identity({ usr: null }) }), { user: false, allowUnlicensed: true })
    expect(res.call.usr).toBeNull()
  })

  it('counts the refused calls in the rate of the portal', async () => {
    await detach()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
    for (let i = 0; i < 100; i++) await requireBrokerCall(req(), { user: false })
    expect((await denied(req(), { user: false })).status).toBe(429)
  })
})

describe('requireBrokerCall: last seen', () => {
  it('records lastSeenAt and the portal version at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
    await requireBrokerCall(req({ 'x-pxc-broker-identity': identity({ version: '1.2.3' }) }), opts)
    const first = await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })
    expect(first.lastVersion).toBe('1.2.3')
    expect(first.lastSeenAt?.toISOString()).toBe('2026-12-05T10:00:00.000Z')
    vi.setSystemTime(new Date('2026-12-05T10:00:30Z'))
    await requireBrokerCall(req({ 'x-pxc-broker-identity': identity({ version: '9.9.9' }) }), opts)
    expect((await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })).lastVersion).toBe('1.2.3')
    vi.setSystemTime(new Date('2026-12-05T10:01:01Z'))
    await requireBrokerCall(req({ 'x-pxc-broker-identity': identity({ version: '9.9.9' }) }), opts)
    const last = await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })
    expect(last.lastVersion).toBe('9.9.9')
    expect(last.lastSeenAt?.toISOString()).toBe('2026-12-05T10:01:01.000Z')
  })
})

describe('requireBrokerCall: rate limits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
  })

  async function hit(n: number, o: Parameters<typeof requireBrokerCall>[1]) {
    let last: Awaited<ReturnType<typeof requireBrokerCall>> | undefined
    for (let i = 0; i < n; i++) last = await requireBrokerCall(req(), o)
    return last!
  }

  it('refuses the 11th connect in a minute with 429 and Retry-After', async () => {
    expect((await hit(10, { user: true, limit: 'connect' })).denied).toBeNull()
    const res = await denied(req(), { user: true, limit: 'connect' })
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect(await res.json()).toEqual({ error: 'rate_limited' })
  })

  it('refuses the 7th power action in a minute', async () => {
    expect((await hit(6, { user: true, limit: 'power' })).denied).toBeNull()
    expect((await denied(req(), { user: true, limit: 'power' })).status).toBe(429)
  })

  it('refuses the 31st preference write in a minute with Retry-After', async () => {
    expect((await hit(30, { user: true, limit: 'preferences' })).denied).toBeNull()
    const res = await denied(req(), { user: true, limit: 'preferences' })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBeTruthy()
  })

  it('refuses the 101st request of a portal in a second, whoever the user is', async () => {
    expect((await hit(100, { user: false })).denied).toBeNull()
    const res = await denied(req(), { user: false })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    vi.advanceTimersByTime(1000)
    expect((await requireBrokerCall(req(), { user: false })).denied).toBeNull()
  })

  it('counts a user in the limit of its own, not of another user', async () => {
    await prismaTest.vdiUser.create({ data: { id: 'vu2', realmId: 'r1', tenantId: 'default', subject: 'u2', email: 'b@x' } })
    await hit(10, { user: true, limit: 'connect' })
    const other = req({ 'x-pxc-broker-identity': identity({ usr: { realm: 'r1', sub: 'u2' } }) })
    expect((await requireBrokerCall(other, { user: true, limit: 'connect' })).denied).toBeNull()
  })
})

describe('isUserGranted', () => {
  it('is true for a granted user call only', async () => {
    const { isUserGranted } = await import('./guard')
    expect(isUserGranted(await requireBrokerCall(req(), { user: true }))).toBe(true)
    expect(isUserGranted(await requireBrokerCall(req(), { user: false }))).toBe(false)
    expect(isUserGranted(await requireBrokerCall(req({ 'x-pxc-broker-token': 'x' }), { user: true }))).toBe(false)
  })
})
