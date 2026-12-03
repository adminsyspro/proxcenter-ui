import { beforeEach, describe, expect, it, vi } from 'vitest'

const { pveFetch } = vi.hoisted(() => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))

import { findDispatchedCopy, isPveRefusal } from './dispatched'

const conn = { id: 'conn-a' } as any
const task = (over: Record<string, unknown>) => ({ type: 'qmigrate', id: '105', upid: 'UPID:pve1:a:b:c:qmigrate:105:root@pam:', starttime: 1000, ...over })

beforeEach(() => { pveFetch.mockReset() })

const TARGET = { node: 'pve3-dr', vmid: 98708 }
const tunnel = (node: string, vmid: number) => [{ n: 1, t: `2026-12-03 08:32:02 remote: started tunnel worker 'UPID:${node}:00135ED0:10E44CDD:6B111AF2:qmtunnel:${vmid}:root@pam!root:'` }]

/** Route the task list and the logs of the tasks by path. */
function route(list: unknown, logs: Record<string, unknown> = {}) {
  pveFetch.mockImplementation(async (_c: unknown, path: string) => {
    if (path.includes('/tasks?')) {
      if (list instanceof Error) throw list
      return typeof list === 'function' ? (list as () => unknown)() : list
    }
    for (const [upid, log] of Object.entries(logs)) {
      if (path.includes(encodeURIComponent(upid))) {
        if (log instanceof Error) throw log
        return log
      }
    }
    return []
  })
}

describe('findDispatchedCopy', () => {
  it('finds the remote copy to the move target, proven by its tunnel line (lab log, 03/12)', async () => {
    route(
      [task({ upid: 'UPID:old', starttime: 900 }), task({ upid: 'UPID:other-guest', id: '106', starttime: 1005 }), task({ upid: 'UPID:ours', starttime: 1002 })],
      { 'UPID:ours': tunnel('pve3-dr', 98708) },
    )
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000)).resolves.toEqual({ state: 'started', upid: 'UPID:ours' })
    expect(pveFetch).toHaveBeenCalledWith(conn, '/nodes/pve1/tasks?vmid=105&typefilter=qmigrate&source=all&since=1000&limit=20')
    expect(pveFetch).toHaveBeenCalledWith(conn, `/nodes/pve1/tasks/${encodeURIComponent('UPID:ours')}/log?start=0&limit=10`)
  })

  it('never takes a migration inside the cluster, nor a copy to another target, for the move (security review)', async () => {
    route([task({ upid: 'UPID:local', starttime: 1001 }), task({ upid: 'UPID:elsewhere', starttime: 1002 })], {
      'UPID:local': [{ n: 1, t: "2026-12-03 09:00:00 starting migration of VM 105 to node 'pve2' (10.42.0.102)" }],
      'UPID:elsewhere': tunnel('pve1-dr', 98708),
    })
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { attempts: 1 })).resolves.toEqual({ state: 'not-started' })
  })

  it('ignores a migration started after the window of the dispatch', async () => {
    route([task({ upid: 'UPID:late', starttime: 1000 + 16 * 60 })], { 'UPID:late': tunnel('pve3-dr', 98708) })
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { attempts: 1 })).resolves.toEqual({ state: 'not-started' })
  })

  it('reads again while the task has logged nothing yet, then finds its tunnel', async () => {
    let n = 0
    pveFetch.mockImplementation(async (_c: unknown, path: string) => {
      if (path.includes('/tasks?')) return [task({ upid: 'UPID:ours', starttime: 1001 })]
      n++
      return n === 1 ? [{ n: 1, t: 'no content' }] : tunnel('pve3-dr', 98708)
    })
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { delayMs: 1 })).resolves.toEqual({ state: 'started', upid: 'UPID:ours' })
  })

  it('says unknown when nothing could be read or the tunnel never showed, not-started once the list was read empty', async () => {
    route(new Error('connect ETIMEDOUT'))
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { attempts: 2, delayMs: 1 })).resolves.toEqual({ state: 'unknown' })

    route([task({ upid: 'UPID:ours', starttime: 1001 })], { 'UPID:ours': [] })
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { attempts: 2, delayMs: 1 })).resolves.toEqual({ state: 'unknown' })

    let first = true
    route(() => { if (first) { first = false; throw new Error('reset') } return null })
    await expect(findDispatchedCopy(conn, 'pve1', 105, TARGET, 1000, { attempts: 2, delayMs: 1 })).resolves.toEqual({ state: 'not-started' })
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
