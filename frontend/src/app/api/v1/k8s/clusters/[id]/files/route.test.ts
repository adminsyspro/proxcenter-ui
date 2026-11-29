import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const listMock = vi.fn()
const readMock = vi.fn()
const auditMock = vi.fn()
vi.mock('@/lib/k8s/podAccess/gate', () => ({ requirePodAccess: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/podAccess/files', () => ({ listDirectory: (...a: any[]) => listMock(...a), readFile: (...a: any[]) => readMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))

const cred = { credential: 'tok' }
const q = (path: string, extra = '') => `http://localhost/api/v1/k8s/clusters/c1/files?namespace=web&pod=shop&container=app&path=${encodeURIComponent(path)}${extra}`

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, clusterName: 'lab', credential: cred })
  listMock.mockReset().mockResolvedValue({ ok: true, entries: [{ name: 'a', type: 'file' }], truncated: false })
  readMock.mockReset().mockResolvedValue({ ok: true, content: Buffer.from('hello') })
  auditMock.mockReset()
})

describe('GET files', () => {
  it('lists a normalised path and audits it', async () => {
    const { GET } = await import('./route')
    const res = await callRoute(GET, { params: { id: 'c1' }, url: q('/etc/../var/') })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ path: '/var', entries: [{ name: 'a', type: 'file' }], truncated: false })
    expect(listMock).toHaveBeenCalledWith(cred, { namespace: 'web', pod: 'shop', container: 'app' }, '/var')
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'read', resourceType: 'kubernetesPodFiles', status: 'success', details: { path: '/var', entries: 1 } })
  })
  it('maps failures, audits them, refuses a bad query before the gate', async () => {
    const { GET } = await import('./route')
    listMock.mockResolvedValueOnce({ ok: false, error: 'no_shell' })
    const res = await callRoute(GET, { params: { id: 'c1' }, url: q('/') })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'no_shell' })
    expect(auditMock.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { error: 'no_shell' } })
    expect((await callRoute(GET, { params: { id: 'c1' }, url: q('relative') })).status).toBe(400)
    expect((await callRoute(GET, { params: { id: 'c1' }, url: 'http://localhost/x?namespace=web&pod=shop' })).status).toBe(400)
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 403 }) })
    expect((await callRoute(GET, { params: { id: 'c1' }, url: q('/') })).status).toBe(403)
  })
})

describe('GET files/download', () => {
  it('sends the file as an attachment with a safe name, audited with its size', async () => {
    const { GET } = await import('./download/route')
    const res = await callRoute(GET, { params: { id: 'c1' }, url: q('/etc/my "conf"é.txt') })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="my _conf__.txt"; filename*=UTF-8''${encodeURIComponent('my "conf"é.txt')}`)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('hello')
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'export', details: { bytes: 5 } })
  })
  it('413 past the cap, 404 when absent', async () => {
    const { GET } = await import('./download/route')
    readMock.mockResolvedValueOnce({ ok: false, error: 'too_large' })
    expect((await callRoute(GET, { params: { id: 'c1' }, url: q('/big') })).status).toBe(413)
    readMock.mockResolvedValueOnce({ ok: false, error: 'not_found' })
    expect((await callRoute(GET, { params: { id: 'c1' }, url: q('/none') })).status).toBe(404)
    readMock.mockResolvedValueOnce({ ok: false, error: 'timeout' })
    expect((await callRoute(GET, { params: { id: 'c1' }, url: q('/slow') })).status).toBe(504)
  })
})
