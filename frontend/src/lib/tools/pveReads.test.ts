import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ pveFetch: vi.fn(), getConnectionById: vi.fn() }))

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: h.pveFetch }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: h.getConnectionById }))

import { clearPveReads, LIVE_READ_TTL_MS, readPve } from './pveReads'
import { ToolBudgetError, type ToolContext } from './types'

const reserve = vi.fn()
const ctx = { tenantId: 't1', pveBudget: { reserve, reserveScan: vi.fn() } } as unknown as ToolContext

beforeEach(() => {
  vi.useRealTimers()
  clearPveReads()
  reserve.mockReset()
  h.getConnectionById.mockReset().mockImplementation(async (id: string) => ({ id }))
  h.pveFetch.mockReset().mockImplementation(async (_conn: unknown, path: string) => `read ${path}`)
})

describe('readPve', () => {
  it('reserves the whole group before the first read, and loads the connection once', async () => {
    const reads = await readPve(ctx, 'c1', ['/a', '/b', '/c'])

    expect(reserve).toHaveBeenCalledExactlyOnceWith('c1', 3)
    expect(reads.map(r => r.status === 'fulfilled' && r.value)).toEqual(['read /a', 'read /b', 'read /c'])
    expect(h.getConnectionById).toHaveBeenCalledTimes(1)
  })

  it('sends nothing at all when the budget refuses the group', async () => {
    reserve.mockImplementation(() => {
      throw new ToolBudgetError('later')
    })

    await expect(readPve(ctx, 'c1', ['/a', '/b'])).rejects.toBeInstanceOf(ToolBudgetError)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it('reserves only what is not in the cache, and nothing when all of it is', async () => {
    await readPve(ctx, 'c1', ['/a'])
    await readPve(ctx, 'c1', ['/a', '/b'])
    await readPve(ctx, 'c1', ['/a', '/b'])

    expect(reserve.mock.calls).toEqual([['c1', 1], ['c1', 1]])
    expect(h.pveFetch).toHaveBeenCalledTimes(2)
  })

  it('never shares a reading between two tenants, nor past its time', async () => {
    vi.useFakeTimers()
    await readPve(ctx, 'c1', ['/a'])
    await readPve({ ...ctx, tenantId: 't2' }, 'c1', ['/a'])
    expect(h.pveFetch).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(LIVE_READ_TTL_MS)
    await readPve(ctx, 'c1', ['/a'])
    expect(h.pveFetch).toHaveBeenCalledTimes(3)
  })

  it('settles each read on its own and does not keep a failed one', async () => {
    h.pveFetch.mockRejectedValueOnce(new Error('403'))

    expect((await readPve(ctx, 'c1', ['/a', '/b'])).map(r => r.status)).toEqual(['rejected', 'fulfilled'])
    expect((await readPve(ctx, 'c1', ['/a', '/b'])).map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
  })

  it('rejects when the connection cannot be loaded: an unreadable cluster is not a cluster without Ceph', async () => {
    h.getConnectionById.mockRejectedValue(new Error('gone'))

    await expect(readPve(ctx, 'c1', ['/a'])).rejects.toThrow('gone')
  })

  it('works without a budget, as for the in-app assistant', async () => {
    await expect(readPve({ tenantId: 't1' } as ToolContext, 'c1', ['/a'])).resolves.toHaveLength(1)
  })
})
