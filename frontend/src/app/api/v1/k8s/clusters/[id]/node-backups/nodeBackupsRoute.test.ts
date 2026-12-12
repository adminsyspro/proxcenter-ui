import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ perm: vi.fn(), backupPerm: vi.fn(), cluster: vi.fn(), list: vi.fn(), resolve: vi.fn() }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.perm(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', BACKUP_VIEW: 'backup.view' }, checkPermission: (...a: unknown[]) => m.backupPerm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/resources', () => ({ listResources: (...a: unknown[]) => m.list(...a) }))
vi.mock('@/lib/k8s/server/nodeBackups', () => ({ resolveNodeBackups: (...a: unknown[]) => m.resolve(...a) }))

import { GET } from './route'

const params = { id: 'c1' }
const report = { nodes: [{ node: 'cp-1', vm: null, unmatched: 'no_match', coverage: null, latest: null }], pending: false, excludeTag: 'no-backup' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.backupPerm.mockResolvedValue(null)
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  m.list.mockImplementation(async (_i: unknown, kind: string) => ({
    ok: true,
    value: {
      truncated: false,
      items: kind === 'node'
        ? [{ name: 'cp-1', summary: {} }]
        : [{ name: 'pv-a', summary: { driver: 'csi.proxmox.sinextra.dev' } }, { name: 'pv-b', summary: { driver: 'rbd.csi.ceph.com' } }, { name: 'pv-c', summary: {} }],
    },
  }))
  m.resolve.mockResolvedValue(report)
})

describe('GET node-backups', () => {
  it('reports the node VMs and counts the Proxmox CSI volumes their backups leave out', async () => {
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(res)).toEqual({ ...report, csiVolumes: 1 })
    expect(m.perm).toHaveBeenCalledWith('k8s.view', 'c1')
    expect(m.backupPerm).toHaveBeenCalledWith('backup.view')
    expect(m.resolve).toHaveBeenCalledWith('t1', 'c1', ['cp-1'])
  })

  it('is for whoever sees the whole cluster and the backups, before any call to the cluster or Proxmox', async () => {
    m.perm.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await callRoute(GET, { params })).status).toBe(403)
    m.backupPerm.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await callRoute(GET, { params })).status).toBe(403)
    expect(m.list).not.toHaveBeenCalled()
    expect(m.resolve).not.toHaveBeenCalled()
  })

  it('leaves the note out when the volumes cannot be read', async () => {
    m.list.mockImplementation(async (_i: unknown, kind: string) => (kind === 'node' ? { ok: true, value: { truncated: false, items: [{ name: 'cp-1', summary: {} }] } } : { ok: false, errorCode: 'forbidden' }))
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ csiVolumes: 0 })
  })
})
