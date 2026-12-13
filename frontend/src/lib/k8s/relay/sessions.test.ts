import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ count: vi.fn(), tokens: vi.fn(), streams: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesRelayToken: { count: (...a: unknown[]) => m.count(...a), findMany: (...a: unknown[]) => m.tokens(...a) },
    kubernetesRelayStream: { findMany: (...a: unknown[]) => m.streams(...a) },
  },
}))

import { clientLabel } from './clientLabel'
import { listRelaySessions, PAGE_SIZE_MAX, STREAM_STALE_MS } from './sessions'

const NOW = new Date('2026-12-13T12:00:00Z')
const token = (id: string, over: Record<string, unknown> = {}) => ({
  id, userId: `u-${id}`, userEmail: `${id}@lab`, prefix: `pxck_${id}`, issuedAt: new Date('2026-12-13T08:00:00Z'), expiresAt: new Date('2026-12-13T16:00:00Z'),
  revokedAt: null, revokedBy: null, revokedReason: null, lastUsedAt: new Date('2026-12-13T11:59:00Z'), lastIp: '10.0.0.9',
  calls: 0, lastCallAt: null, client: null, ...over,
})

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.count.mockResolvedValue(2)
  m.tokens.mockResolvedValue([token('a', { calls: 12, lastCallAt: new Date('2026-12-13T11:59:30Z'), client: 'kubectl/v1.37.4 (linux/amd64)' }), token('b')])
  m.streams.mockResolvedValue([{ id: 's1', tokenId: 'a', kind: 'exec', resource: 'pods', namespace: 'web', name: 'p', clientIp: '10.0.0.9', startedAt: new Date('2026-12-13T11:50:00Z') }])
})

describe('listRelaySessions', () => {
  it('reads the live tokens with the calls the orchestrators counted, their client and the streams held open now', async () => {
    const r = await listRelaySessions('c1', 'active', 1, 10, NOW)
    expect(r.total).toBe(2)
    const q = m.tokens.mock.calls[0][0]
    expect(q.where).toEqual({ clusterId: 'c1', revokedAt: null, expiresAt: { gt: NOW } })
    expect(q).toMatchObject({ skip: 10, take: 10, orderBy: { issuedAt: 'desc' } })
    expect(q.select.tokenHash).toBeUndefined()
    expect(m.streams.mock.calls[0][0].where).toEqual({ clusterId: 'c1', tokenId: { in: ['a', 'b'] }, lastSeen: { gt: new Date(NOW.getTime() - STREAM_STALE_MS) } })
    const [a, b] = r.sessions
    expect(a).toMatchObject({ id: 'a', state: 'active', calls: 12, lastCallAt: '2026-12-13T11:59:30.000Z', client: 'kubectl/v1.37.4 (linux/amd64)' })
    expect(a.streams).toEqual([{ id: 's1', kind: 'exec', resource: 'pods', namespace: 'web', name: 'p', clientIp: '10.0.0.9', startedAt: '2026-12-13T11:50:00.000Z' }])
    expect(b).toMatchObject({ id: 'b', calls: 0, lastCallAt: null, client: null, streams: [] })
  })

  it('reads the ended ones, revoked or expired, without asking for streams', async () => {
    m.tokens.mockResolvedValue([
      token('r', { revokedAt: new Date('2026-12-13T10:00:00Z'), revokedBy: 'admin@lab', revokedReason: 'revoked by an administrator' }),
      token('e', { expiresAt: new Date('2026-12-13T11:00:00Z') }),
    ])
    const r = await listRelaySessions('c1', 'past', 0, 25, NOW)
    expect(m.tokens.mock.calls[0][0].where).toEqual({ clusterId: 'c1', OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: NOW } }] })
    expect(m.streams).not.toHaveBeenCalled()
    expect(r.sessions.map(s => [s.state, s.revokedBy])).toEqual([['revoked', 'admin@lab'], ['expired', null]])
  })

  it('bounds the page size, and reads nothing more for an empty page', async () => {
    m.tokens.mockResolvedValue([])
    expect(await listRelaySessions('c1', 'active', -3, 10_000, NOW)).toEqual({ total: 2, sessions: [] })
    expect(m.tokens.mock.calls[0][0]).toMatchObject({ skip: 0, take: PAGE_SIZE_MAX })
    expect(m.streams).not.toHaveBeenCalled()
  })
})

describe('clientLabel', () => {
  it.each([
    ['kubectl/v1.37.4 (linux/amd64) kubernetes/1a2b3c4', 'kubectl 1.37.4'],
    ['k9s/v0.50.6 (linux/amd64)', 'k9s 0.50.6'],
    ['OpenLens/6.5.2', 'OpenLens 6.5.2'],
    ['Go-http-client/1.1', 'Go-http-client 1.1'],
    ['something odd', 'something'],
    ['', null],
    [null, null],
  ])('%s → %s', (ua, label) => expect(clientLabel(ua)).toBe(label))
})
