import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fetch: vi.fn(), reach: vi.fn() }))
vi.mock('@/lib/rbac/connectionReach', () => ({ connectionReach: h.reach }))
vi.mock('@/lib/orchestrator', () => ({
  orchestratorFetch: h.fetch,
  orchestratorPath: (s: TemplateStringsArray, ...v: string[]) => String.raw({ raw: s }, ...v),
}))

import { isReportReached, listReachedReports, refuseUnreachedReport } from './recordScope'

const ALL = { all: true, has: () => true }
const C1 = { all: false, has: (id: unknown) => id === 'c1' }
const ROWS = [
  { id: 'r1', connection_ids: ['c1'] }, { id: 'r2', connection_ids: ['c1', 'c2'] },
  { id: 'r3', connection_ids: [] }, { id: 'r4', connection_ids: null }, { id: 'r5', connection_ids: ['c1'] },
]
const query = { limit: 50, offset: 0, type: '', status: '' }

beforeEach(() => { h.fetch.mockReset(); h.reach.mockReset().mockResolvedValue(C1) })

it('reaches a record when every cluster it covers is granted; none named is the whole fleet', () => {
  expect(ROWS.map(r => isReportReached(r, C1))).toEqual([true, false, false, false, true])
  expect(ROWS.every(r => isReportReached(r, ALL))).toBe(true)
  expect(isReportReached(undefined, C1)).toBe(false)
})

describe('refuseUnreachedReport', () => {
  it('reads nothing for a caller nothing narrows', async () => {
    h.reach.mockResolvedValue(ALL)
    expect(await refuseUnreachedReport('report', 'r1', 'reports.view')).toBeNull()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('judges the stored report or schedule', async () => {
    h.fetch.mockResolvedValue(ROWS[0])
    expect(await refuseUnreachedReport('schedule', 's1', 'reports.manage')).toBeNull()
    expect(h.fetch).toHaveBeenCalledWith('/reports/schedules/s1')
    h.fetch.mockResolvedValue(ROWS[2])
    expect((await refuseUnreachedReport('report', 'r3', 'reports.manage'))?.status).toBe(404)
    expect(h.fetch).toHaveBeenLastCalledWith('/reports/r3')
  })
})

describe('listReachedReports', () => {
  it('passes the page through for a caller nothing narrows', async () => {
    h.reach.mockResolvedValue(ALL)
    const page = { data: ROWS, total: 90 }
    h.fetch.mockResolvedValue(page)
    expect(await listReachedReports({ limit: 10, offset: 20, type: 'backup', status: 'completed' }, 'reports.view')).toBe(page)
    expect(h.fetch).toHaveBeenCalledWith('/reports?limit=10&offset=20&type=backup&status=completed')
  })

  it('cuts the page after the filter otherwise', async () => {
    h.fetch.mockResolvedValue({ data: ROWS, total: 5, limit: 1000, offset: 0 })
    expect(await listReachedReports({ ...query, limit: 1, offset: 1 }, 'reports.view')).toEqual({ data: [ROWS[4]], total: 2, limit: 1, offset: 1 })
    h.fetch.mockResolvedValue({ data: null })
    expect(await listReachedReports(query, 'reports.view')).toMatchObject({ data: [], total: 0 })
  })
})
