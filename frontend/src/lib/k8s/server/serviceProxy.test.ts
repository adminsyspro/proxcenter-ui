import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const requestMock = vi.fn()
vi.mock('node:https', () => ({ default: { request: (...a: any[]) => requestMock(...a) } }))

import { resetAnswerBudget } from './answerBudget'
import { proxyGetJson, proxyUrl, ProxyError } from './serviceProxy'

const target = { namespace: 'opencost', service: 'opencost', port: 9003 }
const kc: any = {
  getCurrentCluster: () => ({ server: 'https://k:6443/' }),
  applyToHTTPSOptions: vi.fn(async (o: any) => { o.agent = 'guarded'; o.headers.Authorization = 'Bearer t' }),
}

function answer(status: number, chunks: string[]) {
  requestMock.mockImplementation((_url: string, _opts: any, cb: (res: any) => void) => {
    const req: any = new EventEmitter()
    req.setTimeout = vi.fn()
    req.destroy = (e: Error) => req.emit('error', e)
    req.end = () => {
      const res: any = new EventEmitter()
      res.statusCode = status
      cb(res)
      for (const c of chunks) res.emit('data', Buffer.from(c))
      res.emit('end')
    }
    return req
  })
}

beforeEach(() => { requestMock.mockReset(); resetAnswerBudget() })

describe('proxyUrl', () => {
  it('builds the service proxy URL with the query', () => {
    expect(proxyUrl('https://k:6443/', target, 'allocation/compute', { window: '7d', aggregate: 'namespace' }))
      .toBe('https://k:6443/api/v1/namespaces/opencost/services/opencost:9003/proxy/allocation/compute?window=7d&aggregate=namespace')
  })
  it('refuses anything that could leave the service path', () => {
    expect(() => proxyUrl('https://k', { ...target, namespace: '../x' }, 'a')).toThrow(ProxyError)
    expect(() => proxyUrl('https://k', { ...target, port: '1/2' }, 'a')).toThrow(ProxyError)
    expect(() => proxyUrl('https://k', target, '../../api/v1/secrets')).toThrow(ProxyError)
    expect(() => proxyUrl('https://k', target, 'a?b=c')).toThrow(ProxyError)
  })
})

describe('proxyGetJson', () => {
  it('goes through the guarded agent with the credential and parses JSON', async () => {
    answer(200, ['{"code":200,', '"data":[]}'])
    expect(await proxyGetJson(kc, target, 'allocation/compute', { window: '24h' })).toEqual({ code: 200, data: [] })
    const [url, opts] = requestMock.mock.calls[0]
    expect(url).toContain('/services/opencost:9003/proxy/allocation/compute?window=24h')
    expect(opts).toMatchObject({ method: 'GET', agent: 'guarded', headers: { Authorization: 'Bearer t' } })
  })
  it('rejects with the status, a body that is not JSON, and an answer too large', async () => {
    answer(403, ['forbidden'])
    await expect(proxyGetJson(kc, target, 'a')).rejects.toMatchObject({ code: 403 })
    answer(200, ['<html>'])
    await expect(proxyGetJson(kc, target, 'a')).rejects.toMatchObject({ code: 502 })
    answer(200, ['x'.repeat(20)])
    await expect(proxyGetJson(kc, target, 'a', {}, { maxBytes: 10 })).rejects.toThrow(/too large/)
  })
  it('counts what it reads with the other answers of the cluster', async () => {
    answer(200, ['{"data":[', '1,'.repeat(1 << 20), '1]}'])
    let read = 0
    // A cluster may hold a quarter of the heap; each of these is worth more than 128 MiB.
    await expect((async () => { for (; read < 200; read++) await proxyGetJson(kc, target, 'a') })()).rejects.toThrow(/too much was read/)
    expect(read).toBeGreaterThan(0)
  })
  it('needs a cluster server', async () => {
    await expect(proxyGetJson({ ...kc, getCurrentCluster: () => null }, target, 'a')).rejects.toThrow(/no cluster/)
  })
})
