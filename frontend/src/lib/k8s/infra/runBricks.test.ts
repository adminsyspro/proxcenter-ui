import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ attach: vi.fn(), getBricks: vi.fn(), putBrick: vi.fn(), start: vi.fn(), found: vi.fn() }))
vi.mock('./repo', () => ({ attachRunBricks: (...a: unknown[]) => m.attach(...a), getBricks: (...a: unknown[]) => m.getBricks(...a), putBrick: (...a: unknown[]) => m.putBrick(...a) }))
vi.mock('./install', () => ({ startBrickInstall: (...a: unknown[]) => m.start(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.found(...a) }))

import { installRunBricks } from './runBricks'

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.attach.mockResolvedValue(2)
  m.found.mockResolvedValue({ row: { name: 'lab', credentialVersion: 1 }, credential: { apiServerUrl: 'https://k', credentialType: 'token', credential: 't' } })
  m.getBricks.mockResolvedValue([
    { brick: 'csi', status: 'pending', options: { storages: ['ZFS-Pool'] } },
    { brick: 'metallb', status: 'pending', options: { range: 'r', cidr: 'c' } },
  ])
})

describe('installRunBricks', () => {
  it('hands the run\'s bricks to the new cluster and starts each, server side', async () => {
    m.start.mockResolvedValue({ ok: true, operationId: 'op' })
    expect(await installRunBricks('t1', 'c1', 'run-1', 'a@b')).toEqual({ started: ['csi', 'metallb'], failed: [] })
    expect(m.attach).toHaveBeenCalledWith('t1', 'run-1', 'c1')
    expect(m.start.mock.calls[0].slice(1)).toEqual(['csi', { storages: ['ZFS-Pool'] }])
    expect(m.start.mock.calls[0][0]).toMatchObject({ tenantId: 't1', clusterId: 'c1', clusterName: 'lab', by: 'a@b' })
  })

  it('never fails the registration: a brick that cannot start is marked failed with its reason', async () => {
    m.start.mockResolvedValueOnce({ ok: false, status: 409, code: 'nodes_unlinked' }).mockRejectedValueOnce(new Error('boom'))
    expect(await installRunBricks('t1', 'c1', 'run-1', 'a@b')).toEqual({ started: [], failed: ['csi', 'metallb'] })
    expect(m.putBrick.mock.calls.map(c => [c[2], c[3].status, c[3].error])).toEqual([['csi', 'failed', 'nodes_unlinked'], ['metallb', 'failed', 'unreachable']])
  })

  it('writes down why a brick could not start, so the cause is not lost', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    m.start.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.42.0.151:6443')).mockResolvedValueOnce({ ok: true, operationId: 'op' })
    await installRunBricks('t', 'c', 'r', 'admin')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('csi'), expect.stringContaining('ECONNREFUSED'))
    log.mockRestore()
  })

  it('does nothing for a run without bricks', async () => {
    m.attach.mockResolvedValue(0)
    expect(await installRunBricks('t1', 'c1', 'run-1', 'a@b')).toEqual({ started: [], failed: [] })
    expect(m.getBricks).not.toHaveBeenCalled()
  })
})
