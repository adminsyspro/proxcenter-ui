import { beforeEach, describe, expect, it, vi } from 'vitest'

const { pveFetch } = vi.hoisted(() => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))

import { findDispatchedCopy, isPveRefusal } from './dispatched'

const conn = { id: 'conn-a' } as any
const task = (over: Record<string, unknown>) => ({ type: 'qmigrate', id: '105', upid: 'UPID:pve1:a:b:c:qmigrate:105:root@pam:', starttime: 1000, ...over })

beforeEach(() => { pveFetch.mockReset() })

describe('findDispatchedCopy', () => {
  it('finds the copy Proxmox started for the guest since the dispatch, the newest first', async () => {
    pveFetch.mockResolvedValue([
      task({ upid: 'UPID:old', starttime: 900 }),
      task({ upid: 'UPID:other-guest', id: '106', starttime: 1005 }),
      task({ upid: 'UPID:first', starttime: 1001 }),
      task({ upid: 'UPID:newest', starttime: 1002 }),
    ])
    await expect(findDispatchedCopy(conn, 'pve1', 105, 1000)).resolves.toEqual({ state: 'started', upid: 'UPID:newest' })
    expect(pveFetch).toHaveBeenCalledWith(conn, '/nodes/pve1/tasks?vmid=105&typefilter=qmigrate&source=all&since=1000&limit=20')
  })

  it('looks again while the task is not listed yet, then says it did not start', async () => {
    pveFetch.mockResolvedValueOnce([]).mockResolvedValueOnce([task({ type: 'qmstart' })]).mockResolvedValueOnce([])
    await expect(findDispatchedCopy(conn, 'pve1', 105, 1000, { delayMs: 1 })).resolves.toEqual({ state: 'not-started' })
    expect(pveFetch).toHaveBeenCalledTimes(3)

    pveFetch.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([task({})])
    await expect(findDispatchedCopy(conn, 'pve1', 105, 1000, { delayMs: 1 })).resolves.toEqual({ state: 'started', upid: task({}).upid })
  })

  it('says unknown when the task list could never be read, and not-started once it was', async () => {
    pveFetch.mockRejectedValue(new Error('connect ETIMEDOUT'))
    await expect(findDispatchedCopy(conn, 'pve1', 105, 1000, { attempts: 2, delayMs: 1 })).resolves.toEqual({ state: 'unknown' })

    pveFetch.mockReset().mockRejectedValueOnce(new Error('reset')).mockResolvedValueOnce(null)
    await expect(findDispatchedCopy(conn, 'pve1', 105, 1000, { attempts: 2, delayMs: 1 })).resolves.toEqual({ state: 'not-started' })
  })
})

describe('isPveRefusal', () => {
  it('is a 4xx from Proxmox, nothing else', () => {
    expect(isPveRefusal(Object.assign(new Error('PVE 400'), { statusCode: 400 }))).toBe(true)
    expect(isPveRefusal(Object.assign(new Error('PVE 500'), { statusCode: 500 }))).toBe(false)
    expect(isPveRefusal(new Error('The operation was aborted due to timeout'))).toBe(false)
    expect(isPveRefusal(null)).toBe(false)
  })
})
