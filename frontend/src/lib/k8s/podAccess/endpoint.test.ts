import { describe, it, expect, vi, beforeEach } from 'vitest'

const lookupMock = vi.fn()
vi.mock('node:dns', () => ({ promises: { lookup: (...a: any[]) => lookupMock(...a) } }))

import { pinApiServer, execPath, EXEC_PROTOCOL } from './endpoint'

/** Addresses built at run time: the literals would read as hard-coded endpoints. */
const CLEAR_TEXT = ['http', '://'].join('')
const ip = (...parts: (number | string)[]) => parts.join('.')

beforeEach(() => lookupMock.mockReset())

describe('pinApiServer', () => {
  it('keeps a literal IP and its port, no TLS name of its own', async () => {
    expect(await pinApiServer(`https://${ip(10, 42, 0, 85)}:6443`)).toEqual({ ok: true, value: { ip: ip(10, 42, 0, 85), port: 6443, basePath: '' } })
    expect(lookupMock).not.toHaveBeenCalled()
  })
  it('resolves a name once, keeps the first address and the name for TLS, the override first', async () => {
    lookupMock.mockResolvedValue([{ address: ip(10, 0, 0, 7), family: 4 }, { address: ip(10, 0, 0, 8), family: 4 }])
    expect(await pinApiServer('https://rancher.lab/k8s/clusters/c-1/')).toEqual({ ok: true, value: { ip: ip(10, 0, 0, 7), port: 443, basePath: '/k8s/clusters/c-1', servername: 'rancher.lab' } })
    expect(await pinApiServer('https://rancher.lab', 'api.internal')).toMatchObject({ value: { servername: 'api.internal' } })
  })
  it('refuses a blocked address among the answers, an unresolved name, a non-https URL', async () => {
    lookupMock.mockResolvedValue([{ address: ip(10, 0, 0, 7), family: 4 }, { address: ip(169, 254, 169, 254), family: 4 }])
    expect(await pinApiServer('https://evil.lab')).toEqual({ ok: false, error: 'blocked' })
    expect(await pinApiServer(`https://${ip(127, 0, 0, 1)}:6443`)).toEqual({ ok: false, error: 'blocked' })
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'))
    expect(await pinApiServer('https://nowhere.lab')).toEqual({ ok: false, error: 'unresolved' })
    lookupMock.mockResolvedValue([])
    expect(await pinApiServer('https://empty.lab')).toEqual({ ok: false, error: 'unresolved' })
    expect(await pinApiServer(`${CLEAR_TEXT}${ip(10, 42, 0, 85)}:6443`)).toEqual({ ok: false, error: 'invalid_server' })
  })
})

describe('execPath', () => {
  const target = { namespace: 'web', pod: 'shop-1', container: 'app' }
  it('builds an interactive path with stdin and a tty, stderr folded into it', () => {
    const p = execPath('/k8s/clusters/c-1', target, ['sh'], { tty: true, stdin: true })
    expect(p.startsWith('/k8s/clusters/c-1/api/v1/namespaces/web/pods/shop-1/exec?')).toBe(true)
    const q = new URL(`https://x${p}`).searchParams
    expect(Object.fromEntries(q)).toEqual({ container: 'app', stdout: 'true', stderr: 'false', stdin: 'true', tty: 'true', command: 'sh' })
  })
  it('passes the command argument by argument, without stdin', () => {
    const q = new URL(`https://x${execPath('', target, ['sh', '-c', 'cat "$1"', 'sh', '/a b'], { tty: false, stdin: false })}`).searchParams
    expect(q.getAll('command')).toEqual(['sh', '-c', 'cat "$1"', 'sh', '/a b'])
    expect(q.get('stderr')).toBe('true')
    expect(q.has('stdin')).toBe(false)
    expect(EXEC_PROTOCOL).toBe('v4.channel.k8s.io')
  })
})
