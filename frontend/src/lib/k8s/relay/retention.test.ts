import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ clusters: vi.fn(), delTokens: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesCluster: { findMany: (...a: unknown[]) => m.clusters(...a) },
    kubernetesRelayToken: { deleteMany: (...a: unknown[]) => m.delTokens(...a) },
  },
}))
vi.mock('@/lib/scheduler/lease', () => ({ tryAcquireLease: vi.fn(), releaseLease: vi.fn() }))

import { purgeRelaySessions, startRelayRetentionSweeper } from './retention'

const NOW = new Date('2026-12-13T12:00:00Z')
const DAY = 86_400_000

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusters.mockResolvedValue([{ id: 'c1', relayRetentionDays: 90 }, { id: 'c2', relayRetentionDays: 7 }])
  m.delTokens.mockResolvedValue({ count: 3 })
})

afterEach(() => vi.useRealTimers())

describe('purgeRelaySessions', () => {
  it("keeps each cluster's ended sessions as long as it says", async () => {
    expect(await purgeRelaySessions(NOW)).toEqual({ sessions: 6 })
    const c1 = new Date(NOW.getTime() - 90 * DAY)
    const c2 = new Date(NOW.getTime() - 7 * DAY)
    expect(m.delTokens.mock.calls.map(c => c[0])).toEqual([
      { where: { clusterId: 'c1', OR: [{ expiresAt: { lt: c1 } }, { revokedAt: { lt: c1 } }] } },
      { where: { clusterId: 'c2', OR: [{ expiresAt: { lt: c2 } }, { revokedAt: { lt: c2 } }] } },
    ])
  })
})

describe('startRelayRetentionSweeper', () => {
  it('purges only when it holds the lease, and never throws', async () => {
    vi.useFakeTimers()
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pass = vi.fn().mockResolvedValue({ sessions: 0 })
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
