import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ scope: vi.fn() }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { BACKUP_VIEW: 'backup.view' }, getCurrentRbacInfraScope: h.scope }))

import { listVisibleDrills, mayReadDrill } from './visibility'

const row = (connection_id: string, node = 'n1', i = 0) => ({ connection_id, node, i })
const limited = { fullConnections: new Set(['c1']), nodesByConnection: new Map([['c2', new Set(['n2'])]]), guestDerived: true }

beforeEach(() => { h.scope.mockReset().mockResolvedValue(limited) })

it('reads a drill on a granted cluster or node, a tag or pool grant opening none', async () => {
  expect(await mayReadDrill(row('c1'))).toBe(true)
  expect(await mayReadDrill(row('c2', 'n2'))).toBe(true)
  expect(await mayReadDrill(row('c2', 'n1'))).toBe(false)
  expect(await mayReadDrill(row('c3'))).toBe(false)
  expect(await mayReadDrill(undefined)).toBe(false)
  h.scope.mockResolvedValue(null)
  expect(await mayReadDrill(undefined)).toBe(true)
})

it('keeps the page of the orchestrator for a caller nothing narrows', async () => {
  h.scope.mockResolvedValue(null)
  const read = vi.fn(async () => ({ data: { data: [row('c3')], total: 41 } }))
  expect(await listVisibleDrills(read, 20, 40)).toEqual({ data: [row('c3')], total: 41 })
  expect(read).toHaveBeenCalledWith(20, 40)
  expect(await listVisibleDrills(async () => ({}), 20, 0)).toEqual({ data: [], total: 0 })
})

it('reads on until the rows are exhausted, then cuts the page', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => row(i % 2 ? 'c1' : 'c3', 'n1', i))
  const read = vi.fn(async (limit: number, offset: number) => ({ data: { data: rows.slice(offset, offset + limit), total: 150 } }))
  const page = await listVisibleDrills(read, 10, 70)
  expect(read).toHaveBeenCalledTimes(2)
  expect(page.total).toBe(75)
  expect(page.data.map(r => r.i)).toEqual([141, 143, 145, 147, 149])
})
