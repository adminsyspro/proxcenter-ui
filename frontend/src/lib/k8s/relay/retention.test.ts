import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ clusters: vi.fn(), calls: vi.fn(), delCalls: vi.fn(), delTokens: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesCluster: { findMany: (...a: unknown[]) => m.clusters(...a) },
    kubernetesRelayCall: { findMany: (...a: unknown[]) => m.calls(...a), deleteMany: (...a: unknown[]) => m.delCalls(...a) },
    kubernetesRelayToken: { deleteMany: (...a: unknown[]) => m.delTokens(...a) },
  },
}))
vi.mock('@/lib/scheduler/lease', () => ({ tryAcquireLease: vi.fn(), releaseLease: vi.fn() }))

import { DEAD_TOKEN_KEEP_DAYS, purgeRelayJournal, RELAY_RETENTION_BATCH, RELAY_RETENTION_MAX_BATCHES, startRelayRetentionSweeper } from './retention'

const NOW = new Date('2026-12-13T12:00:00Z')
const DAY = 86_400_000
const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `x${i}` }))

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusters.mockResolvedValue([{ id: 'c1', relayLogRetentionDays: 90 }, { id: 'c2', relayLogRetentionDays: 7 }])
  m.calls.mockResolvedValue([])
  m.delCalls.mockImplementation(async (a: { where: { id: { in: string[] } } }) => ({ count: a.where.id.in.length }))
  m.delTokens.mockResolvedValue({ count: 3 })
})

afterEach(() => vi.useRealTimers())

describe('purgeRelayJournal', () => {
  it("keeps each cluster's calls as long as it says, then drops tokens dead for 30 days", async () => {
    m.calls.mockResolvedValueOnce(ids(2)).mockResolvedValueOnce(ids(1))
    expect(await purgeRelayJournal(NOW)).toEqual({ calls: 3, tokens: 3, complete: true })
    const wheres = m.calls.mock.calls.map(c => c[0].where)
    expect(wheres[0]).toEqual({ clusterId: 'c1', createdAt: { lt: new Date(NOW.getTime() - 90 * DAY) } })
    expect(wheres[1]).toEqual({ clusterId: 'c2', createdAt: { lt: new Date(NOW.getTime() - 7 * DAY) } })
    const dead = new Date(NOW.getTime() - DEAD_TOKEN_KEEP_DAYS * DAY)
    expect(m.delTokens).toHaveBeenCalledWith({ where: { OR: [{ expiresAt: { lt: dead } }, { revokedAt: { lt: dead } }] } })
  })

  it('goes on in batches and stops at the cap, the rest for the next pass', async () => {
    m.calls.mockResolvedValue(ids(RELAY_RETENTION_BATCH))
    const r = await purgeRelayJournal(NOW)
    expect(r).toEqual({ calls: RELAY_RETENTION_BATCH * RELAY_RETENTION_MAX_BATCHES, tokens: 0, complete: false })
    expect(m.delTokens).not.toHaveBeenCalled()
  })
})

describe('startRelayRetentionSweeper', () => {
  it('purges only when it holds the lease, and never throws', async () => {
    vi.useFakeTimers()
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pass = vi.fn().mockResolvedValue({ calls: 0, tokens: 0, complete: true })
    const acquire = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('db down'))
    const stop = startRelayRetentionSweeper({ intervalMs: 1000, initialDelayMs: 10, pass, acquireLease: acquire })
    await vi.advanceTimersByTimeAsync(10)
    expect(pass).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(pass).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(quiet).toHaveBeenCalled()
    stop()
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(acquire).toHaveBeenCalledTimes(3)
    quiet.mockRestore()
  })
})
