import { beforeEach, expect, it, vi } from 'vitest'

const { getVdcContextMock } = vi.hoisted(() => ({ getVdcContextMock: vi.fn() }))
vi.mock('./context', () => ({ getVdcContext: getVdcContextMock, clearVdcContextCache: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdc: { findMany: vi.fn(async () => []) }, tenant: { findMany: vi.fn(async () => []) } } }))

import { vdcVmidsCache } from './vmidsCache'
import { clearVdcScopeCache } from './scope'

const entry = { data: new Map([['conn-1', new Set(['100'])]]), expiry: Number.MAX_SAFE_INTEGER }

beforeEach(() => {
  vdcVmidsCache.clear()
  for (const key of ['t1::all', 't1::vA', 't2::all']) vdcVmidsCache.set(key, entry)
})

it('a change of the vDCs of a tenant drops the guest ids kept for it', () => {
  clearVdcScopeCache('t1')
  expect([...vdcVmidsCache.keys()]).toEqual(['t2::all'])
  clearVdcScopeCache()
  expect(vdcVmidsCache.size).toBe(0)
})
