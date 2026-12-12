import { describe, it, expect, vi, beforeEach } from 'vitest'

const core = { listServiceForAllNamespaces: vi.fn(), readNamespacedConfigMap: vi.fn() }
const proxyMock = vi.fn()
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => core, kc: {} } : { ok: false }) }))
vi.mock('./serviceProxy', () => ({ proxyGetJson: (...a: any[]) => proxyMock(...a) }))

import { getCosts, clearCostCache } from './costs'
import { clearIntegrationCache } from './integrations'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const SVC = { metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ name: 'mcp', port: 8081 }, { name: 'http', port: 9003 }] } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })

beforeEach(() => {
  buildOk = true
  clearCostCache()
  clearIntegrationCache()
  core.listServiceForAllNamespaces.mockReset().mockResolvedValue({ items: [SVC] })
  core.readNamespacedConfigMap.mockReset().mockResolvedValue({ data: { CPU: '0.025', RAM: '0.0035', storage: '0.00004' } })
  proxyMock.mockReset().mockResolvedValue({ code: 200, data: [{ shop: { name: 'shop', totalCost: 2, cpuCost: 2 } }] })
})

describe('getCosts', () => {
  it('asks OpenCost through the service proxy, with its prices, and keeps the answer five minutes', async () => {
    const r = await getCosts(input, '7d', 'namespace')
    expect(r.value).toMatchObject({ window: '7d', aggregate: 'namespace', total: 2, pricing: { source: 'custom', cpu: 0.025 } })
    expect(proxyMock).toHaveBeenCalledWith({}, { namespace: 'opencost', service: 'opencost', port: 9003 }, 'allocation/compute',
      { window: '7d', aggregate: 'namespace', accumulate: 'true', includeIdle: 'true' }, { timeoutMs: 30_000 })
    expect(core.readNamespacedConfigMap).toHaveBeenCalledWith({ name: 'custom-pricing-model', namespace: 'opencost' })
    await getCosts(input, '7d', 'namespace')
    expect(proxyMock).toHaveBeenCalledTimes(1)
    await getCosts(input, '30d', 'namespace')
    expect(proxyMock).toHaveBeenCalledTimes(2)
    expect(core.listServiceForAllNamespaces).toHaveBeenCalledTimes(1)
  })
  it('applies ProxCenter prices at every read of the cached answer, scaling from OpenCost\'s own', async () => {
    proxyMock.mockResolvedValue({ code: 200, data: [{ shop: { name: 'shop', cpuCoreHours: 100, cpuCost: 2.5, totalCost: 2.5 }, __idle__: { name: '__idle__', cpuCost: 2.5, totalCost: 2.5 } }] })
    const rates = { currency: 'EUR' as const, cpu: 0.01, ram: 0.001, storage: 0 }
    const r = await getCosts(input, '7d', 'namespace', rates)
    expect(r.value!.pricing).toEqual({ source: 'proxcenter', currency: 'EUR', cpu: 0.01, ram: 0.001, storage: 0 })
    expect(r.value!.rows.map(x => [x.name, x.cpuCost])).toEqual([['shop', 1], ['__idle__', 1]])
    const again = await getCosts(input, '7d', 'namespace', { ...rates, cpu: 0.02 })
    expect(again.value!.rows[0].cpuCost).toBe(2)
    expect(proxyMock).toHaveBeenCalledTimes(1)
    const plain = await getCosts(input, '7d', 'namespace', null)
    expect(plain.value!.pricing.source).toBe('custom')
  })
  it('scales from OpenCost\'s default prices when it has no custom ones', async () => {
    core.readNamespacedConfigMap.mockRejectedValue(apiError(404))
    proxyMock.mockResolvedValue({ code: 200, data: [{ __idle__: { name: '__idle__', cpuCost: 0.031611, totalCost: 0.031611 } }] })
    const r = await getCosts(input, '24h', 'namespace', { currency: 'USD', cpu: 1, ram: 0, storage: 0 })
    expect(r.value!.rows[0].cpuCost).toBe(1)
  })
  it('says default prices when OpenCost has no pricing ConfigMap', async () => {
    core.readNamespacedConfigMap.mockRejectedValue(apiError(404))
    expect((await getCosts(input, '24h', 'node')).value!.pricing).toEqual({ source: 'default' })
  })
  it('is 404 without OpenCost, and passes the proxy refusal on', async () => {
    core.listServiceForAllNamespaces.mockResolvedValue({ items: [] })
    expect(await getCosts(input, '7d', 'namespace')).toEqual({ ok: false, errorCode: 'not_found' })
    clearIntegrationCache()
    core.listServiceForAllNamespaces.mockResolvedValue({ items: [SVC] })
    proxyMock.mockRejectedValue(apiError(403))
    expect(await getCosts(input, '7d', 'controller')).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await getCosts(input, '7d', 'node')).toEqual({ ok: false, errorCode: 'config' })
  })
})
