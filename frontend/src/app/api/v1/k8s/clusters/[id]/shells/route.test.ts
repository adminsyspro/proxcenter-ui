import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const shellsMock = vi.fn()
vi.mock('@/lib/k8s/podAccess/gate', () => ({ requirePodAccess: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/podAccess/shellProbe', () => ({ namespaceShells: (...a: any[]) => shellsMock(...a) }))

const URL_ = 'http://localhost/api/v1/k8s/clusters/c1/shells'
const post = async (body: any) => {
  const { POST } = await import('./route')
  return callRoute(POST, { params: { id: 'c1' }, url: URL_, method: 'POST', body })
}

beforeEach(() => {
  accessMock.mockReset().mockImplementation(async (_id: string, ns: string) => (ns === 'secret'
    ? { ok: false, response: new Response(JSON.stringify({ error: 'Permission denied: k8s.exec' }), { status: 403 }) }
    : { ok: true, clusterName: 'lab', credential: { credential: 'tok' }, input: { clusterId: 'c1' } }))
  shellsMock.mockReset().mockImplementation(async (_a: any, ns: string, names: Set<string>) => Object.fromEntries([...names].map(n => [`${ns}/${n}/app`, 'sh'])))
})

describe('POST shells', () => {
  it('answers the shell of each container, namespace by namespace, under the terminal and files right', async () => {
    const res = await post({ pods: [{ namespace: 'web', pod: 'a' }, { namespace: 'web', pod: 'b' }, { namespace: 'db', pod: 'c' }] })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ shells: { 'web/a/app': 'sh', 'web/b/app': 'sh', 'db/c/app': 'sh' } })
    expect(accessMock.mock.calls.map(c => c[1]).sort()).toEqual(['db', 'web'])
    expect(shellsMock).toHaveBeenCalledTimes(2)
  })

  it('probes nothing in a namespace out of reach', async () => {
    const res = await post({ pods: [{ namespace: 'secret', pod: 'x' }, { namespace: 'web', pod: 'a' }] })
    expect(await readJson(res)).toEqual({ shells: { 'web/a/app': 'sh' } })
    expect(shellsMock.mock.calls.map(c => c[1])).toEqual(['web'])
  })

  it('refuses a malformed or oversized list', async () => {
    expect((await post({ pods: [{ namespace: 'Web!', pod: 'a' }] })).status).toBe(400)
    expect((await post({ pods: 'x' })).status).toBe(400)
    expect((await post({ pods: Array.from({ length: 501 }, (_, i) => ({ namespace: 'web', pod: `p${i}` })) })).status).toBe(400)
    expect(shellsMock).not.toHaveBeenCalled()
  })
})
