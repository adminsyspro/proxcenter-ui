import { describe, it, expect } from 'vitest'
import real from './__fixtures__/allocation-controller.json'
import { isCostAggregate, isCostWindow, pricingOf, reportOf, rowOf } from './model'

// Allocation shape read from OpenCost on the lab (aggregate=controller, includeIdle), amounts set for the test.
const alloc = (over: Record<string, unknown> = {}) => ({
  name: 'web', properties: { namespace: 'shop', controller: 'web', controllerKind: 'deployment' },
  cpuCost: 1.2, ramCost: 0.8, pvCost: 0.3, networkCost: 0.05, loadBalancerCost: 0.05, gpuCost: 0, totalCost: 2.4,
  cpuCoreRequestAverage: 0.5, cpuEfficiency: 0.2, ramByteRequestAverage: 1e9, ramEfficiency: 0.5, totalEfficiency: 0.31,
  cpuCoreUsageAverage: 0.1, ramByteUsageAverage: 5e8, ...over,
})

describe('rows', () => {
  it('reads costs, efficiencies and the controller identity', () => {
    expect(rowOf('deployment:web', alloc(), 'controller')).toEqual({
      name: 'web', kind: 'deployment', namespace: 'shop', cpuCost: 1.2, ramCost: 0.8, pvCost: 0.3, networkCost: 0.1, gpuCost: 0, totalCost: 2.4,
      cpuEfficiency: 0.2, ramEfficiency: 0.5, totalEfficiency: 0.31, cpuCoresAvg: 0.1, ramBytesAvg: 5e8,
    })
  })
  it('leaves out efficiencies without requests or cost, and clamps a just-begun window at zero', () => {
    const r = rowOf('x', alloc({ cpuCoreRequestAverage: 0, ramByteRequestAverage: 0, cpuCost: -2e-5, totalCost: -7e-5 }), 'namespace')
    expect(r).toMatchObject({ name: 'web', cpuCost: 0, totalCost: 0 })
    expect(r.cpuEfficiency).toBeUndefined()
    expect(r.totalEfficiency).toBeUndefined()
    expect(rowOf('y', alloc({ totalCost: 0 }), 'namespace').totalEfficiency).toBeUndefined()
    expect(rowOf('z', {}, 'node')).toMatchObject({ name: 'z', totalCost: 0 })
  })
  it('names idle capacity, unmounted volumes and unallocated costs', () => {
    expect(rowOf('__idle__', { name: '__idle__' }, 'namespace').special).toBe('idle')
    expect(rowOf('__unmounted__', {}, 'namespace').special).toBe('unmounted')
    expect(rowOf('__unallocated__', {}, 'controller').special).toBe('unallocated')
  })
})

describe('reportOf', () => {
  it('sorts costliest first, idle last, and adds the total', () => {
    const body = { code: 200, data: [{ a: alloc({ name: 'a', totalCost: 1 }), b: alloc({ name: 'b', totalCost: 3 }), __idle__: alloc({ name: '__idle__', totalCost: 9 }) }] }
    const r = reportOf(body, '7d', 'namespace', { source: 'default' })
    expect(r.rows.map(x => x.name)).toEqual(['b', 'a', '__idle__'])
    expect(r.total).toBe(13)
    expect(reportOf({}, '24h', 'node', { source: 'default' })).toMatchObject({ rows: [], total: 0 })
  })
  it('reads a real OpenCost answer', () => {
    const r = reportOf(real as any, '24h', 'controller', { source: 'custom' })
    expect(r.rows.map(x => x.special ?? x.name)).toContain('argocd-repo-server')
    expect(r.rows.at(-1)!.special).toBe('idle')
    expect(r.start).toMatch(/Z$/)
  })
})

describe('ProxCenter prices', () => {
  const reprice = { ours: { cpu: 0.01, ram: 0.002, storage: 0.0001 }, theirs: { cpu: 0.025, ram: 0.0035, storage: 0.00004 } }
  it('prices the quantities OpenCost measured, and adds them up', () => {
    const r = rowOf('web', alloc({ cpuCoreHours: 10, ramByteHours: 5 * 2 ** 30, pvByteHours: 100 * 2 ** 30, gpuCost: 0.5 }), 'namespace', reprice)
    expect(r).toMatchObject({ cpuCost: 0.1, ramCost: 0.01, pvCost: 0.01, networkCost: 0.1, gpuCost: 0.5, totalCost: 0.72 })
    // Same cost-weighted mean as OpenCost, with our costs.
    expect(r.totalEfficiency).toBeCloseTo((0.2 * 0.1 + 0.5 * 0.01) / 0.11, 6)
  })
  it('scales what OpenCost priced without quantities, idle capacity, by the ratio of prices', () => {
    const idle = rowOf('__idle__', { name: '__idle__', cpuCost: 2.5, ramCost: 0.35, pvCost: 0, totalCost: 2.85 }, 'namespace', reprice)
    expect(idle).toMatchObject({ special: 'idle', cpuCost: 1, ramCost: 0.2, totalCost: 1.2 })
    const unpriced = rowOf('x', { cpuCost: 1 }, 'namespace', { ...reprice, theirs: { cpu: 0, ram: 0, storage: 0 } })
    expect(unpriced.cpuCost).toBe(0)
  })
  it('passes the prices through reportOf', () => {
    const r = reportOf({ data: [{ a: alloc({ cpuCoreHours: 1, ramByteHours: 0, cpuCost: 9, ramCost: 9 }) }] }, '7d', 'namespace', { source: 'proxcenter', currency: 'EUR' }, reprice)
    expect(r.rows[0].cpuCost).toBeCloseTo(0.01, 6)
    expect(r.pricing.currency).toBe('EUR')
  })
})

describe('pricing and queries', () => {
  it('reads custom rates and falls back to the defaults', () => {
    expect(pricingOf({ CPU: '0.025', RAM: '0.0035', storage: '0.00004', description: 'lab', provider: 'custom' })).toEqual({ source: 'custom', cpu: 0.025, ram: 0.0035, storage: 0.00004, description: 'lab' })
    expect(pricingOf({ CPU: 'x', RAM: '-1' })).toEqual({ source: 'custom' })
    expect(pricingOf(null)).toEqual({ source: 'default' })
  })
  it('accepts only the known windows and groupings', () => {
    expect(isCostWindow('7d')).toBe(true)
    expect(isCostWindow('1y')).toBe(false)
    expect(isCostAggregate('controller')).toBe(true)
    expect(isCostAggregate('pod')).toBe(false)
  })
})
