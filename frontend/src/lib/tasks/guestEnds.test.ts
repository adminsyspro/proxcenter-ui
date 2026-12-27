import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fetch: vi.fn(), infra: vi.fn(), tenant: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => h.fetch(...a) }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: h.tenant }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: h.infra }))

import { collectGuestEnds, isFormerGuestTask, loadGuestEnds, tenantGuestEnds } from './guestEnds'
import { scopeConnectionTasks } from './scopeTasks'

const conn = {} as Parameters<typeof loadGuestEnds>[0]
const destroy = (id: string, starttime: number, over = {}) => ({ id, starttime, type: 'qmdestroy', status: 'OK', ...over })
let n = 0
const fresh = () => `conn-${++n}`

/** n1 answers, n2 is known offline, n3 fails. */
function cluster(rows: Record<string, unknown[]>) {
  h.fetch.mockImplementation(async (_c: unknown, path: string) => {
    if (path === '/nodes') return [{ node: 'n1', status: 'online' }, { node: 'n2', status: 'offline' }, { node: 'n3', status: 'online' }]
    if (path.startsWith('/nodes/n1/')) return rows[new URL(`http://x${path}`).searchParams.get('typefilter')!] ?? []
    throw new Error('down')
  })
}

beforeEach(() => { h.fetch.mockReset(); h.infra.mockReset(); h.tenant.mockReset().mockResolvedValue('t1') })

describe('collectGuestEnds', () => {
  it('keeps the last successful deletion of each VMID', () => {
    const ends = collectGuestEnds([
      destroy('100', 10), destroy('100', 30), destroy('100', 20),
      destroy('101', 5, { type: 'vzdestroy', status: 'WARNINGS: 1' }),
      destroy('102', 5, { status: 'permission denied' }), destroy('103', 5, { status: undefined }),
      destroy('104', 5, { type: 'qmstart' }), destroy('', 5), destroy('105', 0),
    ])
    expect([...ends]).toEqual([[100, 30], [101, 5]])
  })

  it('adds to what is already known', () => {
    expect([...collectGuestEnds([destroy('100', 5), destroy('101', 7)], new Map([[100, 9]]))]).toEqual([[100, 9], [101, 7]])
  })
})

describe('isFormerGuestTask', () => {
  const ends = new Map([[100, 50]])
  it('is a task started no later than the deletion, the deletion included', () => {
    expect([49, 50, 51].map(t => isFormerGuestTask(ends, '100', t))).toEqual([true, true, false])
  })
  it('is never one without a deletion, nor for a caller that reads everything', () => {
    expect(isFormerGuestTask(ends, 101, 1)).toBe(false)
    expect(isFormerGuestTask(null, 100, 1)).toBe(false)
  })
})

describe('loadGuestEnds', () => {
  it('reads both kinds of guests on the nodes that answer, once for calls close together', async () => {
    cluster({ qmdestroy: [destroy('100', 10)], vzdestroy: [destroy('101', 20, { type: 'vzdestroy' })] })
    const id = fresh()
    const [a, b] = await Promise.all([loadGuestEnds(conn, id, 1000), loadGuestEnds(conn, id, 1001)])

    expect([...a]).toEqual([[100, 10], [101, 20]])
    expect(b).toBe(a)
    expect(h.fetch.mock.calls.filter(c => String(c[1]).includes('/n2/'))).toEqual([])
    expect(h.fetch).toHaveBeenCalledTimes(5)
  })

  it('reads again later, and keeps a deletion its node no longer tells', async () => {
    const id = fresh()
    cluster({ qmdestroy: [destroy('100', 10)] })
    await loadGuestEnds(conn, id, 0)
    cluster({ qmdestroy: [destroy('102', 40)] })
    expect([...(await loadGuestEnds(conn, id, 60_000))]).toEqual([[100, 10], [102, 40]])

    h.fetch.mockRejectedValue(new Error('down'))
    expect([...(await loadGuestEnds(conn, id, 120_000))]).toEqual([[100, 10], [102, 40]])
  })

  it('rejects while the cluster was never read, then tries again', async () => {
    const id = fresh()
    h.fetch.mockRejectedValue(new Error('down'))
    await expect(loadGuestEnds(conn, id, 0)).rejects.toThrow('down')
    cluster({ qmdestroy: [destroy('100', 10)] })
    expect((await loadGuestEnds(conn, id, 1)).get(100)).toBe(10)
  })
})

describe('tenantGuestEnds', () => {
  it('reads nothing for a caller that is not a vDC tenant', async () => {
    h.infra.mockResolvedValue({ kind: 'provider' })
    expect(await tenantGuestEnds(conn, fresh())).toBeNull()
    expect(h.infra).toHaveBeenCalledWith('t1', { ignoreVdcContext: true })
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('reads the deletions for a vDC tenant', async () => {
    h.infra.mockResolvedValue({ kind: 'iaas' })
    cluster({ qmdestroy: [destroy('100', 10)] })
    expect((await tenantGuestEnds(conn, fresh(), 't2'))?.get(100)).toBe(10)
    expect(h.infra).toHaveBeenCalledWith('t2', { ignoreVdcContext: true })
  })
})

describe('scopeConnectionTasks', () => {
  it('leaves out the tasks of the guest a VMID named before', () => {
    const tasks = [{ node: 'n1', id: '100', starttime: 40 }, { node: 'n1', id: '100', starttime: 60 }]
    const scoped = scopeConnectionTasks(tasks, { connId: 'c1', allowedNodes: new Set(['n1']), allowedVmids: new Set(['100']), guestEnds: new Map([[100, 50]]), rbacScope: null })
    expect(scoped).toEqual([tasks[1]])
  })
})
