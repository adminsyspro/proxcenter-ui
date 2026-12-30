import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  clusterPerm: vi.fn(), tenantPerm: vi.fn(), perm: vi.fn(), cluster: vi.fn(), principal: vi.fn(), user: vi.fn(), reauth: vi.fn(),
  run: vi.fn(), apply: vi.fn(), snapshot: vi.fn(), restore: vi.fn(), list: vi.fn(), write: vi.fn(), del: vi.fn(),
  settings: vi.fn(), save: vi.fn(), target: vi.fn(), audit: vi.fn(), remove: vi.fn(), localDelete: vi.fn(), s3Delete: vi.fn(),
  rebuild: vi.fn(), s3list: vi.fn(), provision: vi.fn(), s3guard: vi.fn(),
}))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage', BACKUP_VIEW: 'backup.view', BACKUP_RESTORE: 'backup.restore', BACKUP_DELETE: 'backup.delete' },
  checkPermission: (...a: unknown[]) => m.perm(...a),
}))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a), requireK8sTenantPermission: (...a: unknown[]) => m.tenantPerm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/auth/totp-admin', () => ({ verifyReauthCredentials: (...a: unknown[]) => m.reauth(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { user: { findUnique: (...a: unknown[]) => m.user(...a) } } }))
vi.mock('@/lib/k8s/provisionOrchestrator', () => ({
  getProvisionRun: (...a: unknown[]) => m.run(...a), applyEtcdSettings: (...a: unknown[]) => m.apply(...a),
  etcdSnapshot: (...a: unknown[]) => m.snapshot(...a), etcdDeleteSnapshot: (...a: unknown[]) => m.localDelete(...a), restoreEtcd: (...a: unknown[]) => m.restore(...a),
  rebuildEtcd: (...a: unknown[]) => m.rebuild(...a),
}))
vi.mock('@/lib/k8s/server/etcdOps', () => ({
  listEtcdSnapshots: (...a: unknown[]) => m.list(...a), deleteEtcdSnapshot: (...a: unknown[]) => m.remove(...a), writeEtcdS3Secret: (...a: unknown[]) => m.write(...a), deleteEtcdS3Secret: (...a: unknown[]) => m.del(...a),
}))
vi.mock('@/lib/k8s/etcd/settings', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/etcd/settings')>()),
  getEtcdSettings: (...a: unknown[]) => m.settings(...a), saveEtcdSettings: (...a: unknown[]) => m.save(...a),
}))
vi.mock('@/lib/backups/targets', () => ({ getTargetWithSecret: (...a: unknown[]) => m.target(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/backups/s3', async (orig) => ({ ...(await orig<typeof import('@/lib/backups/s3')>()), deleteS3Object: (...a: unknown[]) => m.s3Delete(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))
vi.mock('@/lib/k8s/etcd/s3Snapshots', () => ({ listEtcdS3Snapshots: (...a: unknown[]) => m.s3list(...a), s3TargetGuard: (...a: unknown[]) => m.s3guard(...a) }))
vi.mock('@/lib/k8s/provisionAccess', () => ({ requireProvisionTarget: (...a: unknown[]) => m.provision(...a) }))

import { GET, PUT } from './route'
import { DELETE as DELETE_SNAPSHOT, POST as SNAPSHOT } from './snapshot/route'
import { POST as RESTORE } from './restore/route'
import { POST as REBUILD } from './rebuild/route'

const params = { id: 'c1' }
const row = (over: Record<string, unknown> = {}) => ({ row: { id: 'c1', name: 'helm-recette', distro: 'k3s', source: 'deployed', provisioningRunId: 'run-1', credentialVersion: 1, ...over }, credential: {} })
const target = { id: 'b1', name: 'Lab MinIO', endpoint: '10.42.0.150:9000', bucket: 'k8s-backups', folder: 'proxcenter', region: '', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }
const snaps = [
  { id: 'local-1', name: 'pxc-manual-srv-1-1765', node: 'srv-1', location: 'local', size: 4, createdAt: '2026-12-10T10:00:00Z', ready: true, error: null },
  { id: 's3-1', name: 'etcd-snapshot-srv-1-1764', node: 'srv-1', location: 's3', size: 4, createdAt: '2026-12-10T09:00:00Z', ready: true, error: null },
]
const s3Snaps = [{ id: 's3obj-etcd-snapshot-srv-1-1764', name: 'etcd-snapshot-srv-1-1764', node: 'srv-1', location: 's3', size: 4, createdAt: '2026-12-10T09:00:00Z', ready: true, error: null }]
const layout = { controlPlane: [{ name: 'srv-1', vmid: 101 }, { name: 'srv-2', vmid: 102 }], workers: [{ name: 'agt-1', vmid: 201 }], changeable: true, connectionId: 'pve-1' }
const settingsView = { scheduleCron: '0 */6 * * *', retention: 5, s3Retention: 10, target: { id: 'b1', name: 'Lab MinIO' } }
const settingsBody = { scheduleCron: '0 */6 * * *', retention: 5, s3Retention: 10, targetId: 'b1' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusterPerm.mockResolvedValue(null)
  m.tenantPerm.mockResolvedValue(null)
  m.perm.mockResolvedValue(null)
  m.cluster.mockResolvedValue(row())
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1' } })
  m.user.mockResolvedValue({ password: 'hash', totpEnabled: true })
  m.reauth.mockResolvedValue(true)
  m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: 'upgrade', progress: 100, layout: { controlPlane: [{ name: 'srv-1' }, { name: 'srv-2' }] } } } })
  m.list.mockResolvedValue({ ok: true, value: { snapshots: snaps, truncated: false } })
  m.settings.mockResolvedValue(null)
  m.target.mockResolvedValue(target)
  m.write.mockResolvedValue({ ok: true, value: { created: true } })
  m.del.mockResolvedValue({ ok: true })
  m.apply.mockResolvedValue({ ok: true, value: { runId: 'run-1', status: 'scaling' } })
  m.snapshot.mockResolvedValue({ ok: true, value: { runId: 'run-1', status: 'scaling' } })
  m.restore.mockResolvedValue({ ok: true, value: { runId: 'run-1', status: 'scaling' } })
  m.audit.mockResolvedValue('a1')
  m.remove.mockResolvedValue({ ok: true, value: { deleted: true } })
  m.localDelete.mockResolvedValue({ ok: true })
  m.s3Delete.mockResolvedValue({ ok: true })
  m.s3guard.mockResolvedValue({ guard: {}, blocked: false })
  m.rebuild.mockResolvedValue({ ok: true, value: { runId: 'run-1', status: 'scaling' } })
  m.s3list.mockResolvedValue({ ok: true, truncated: false, snapshots: s3Snaps })
  m.provision.mockResolvedValue(null)
})

describe('GET etcd', () => {
  it('says why ProxCenter does not drive the etcd of an imported cluster or another distribution', async () => {
    m.cluster.mockResolvedValue(row({ source: 'imported', provisioningRunId: null }))
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ supported: false, reason: 'imported' })
    m.cluster.mockResolvedValue(row({ distro: 'kubeadm' }))
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ supported: false, reason: 'distro' })
    expect(m.list).not.toHaveBeenCalled()
  })

  it('lists the snapshots, and the etcd operation under way', async () => {
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'scaling', phase: 'etcd-restore', progress: 35 } } })
    const body = await readJson(await callRoute(GET, { params }))
    expect(body).toMatchObject({ supported: true, firstServer: null, snapshots: snaps, operation: { phase: 'etcd-restore', running: true, progress: 35, error: null }, busy: true, canManage: true, canRestore: true })
    expect(m.clusterPerm).toHaveBeenCalledWith('k8s.view', 'c1')
    expect(m.perm).toHaveBeenCalledWith('backup.view')
  })

  it('needs the whole cluster and the backups right', async () => {
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(GET, { params })).status).toBe(403)
    expect(m.cluster).not.toHaveBeenCalled()
  })
})

describe('PUT etcd settings', () => {
  it('sends the target to the cluster as a Secret, under the cluster\'s folder, then applies and records the settings', async () => {
    const res = await callRoute(PUT, { method: 'PUT', params, body: settingsBody })
    expect(res.status).toBe(202)
    expect(m.write).toHaveBeenCalledWith({ clusterId: 'c1' }, expect.objectContaining({ endpoint: '10.42.0.150:9000', folder: 'proxcenter/helm-recette-c1', secretKey: 'SK', retention: 10, insecure: true }))
    expect(m.apply).toHaveBeenCalledWith('run-1', { scheduleCron: '0 */6 * * *', retention: 5, s3: true })
    expect(m.save).toHaveBeenCalledWith('t1', 'c1', { scheduleCron: '0 */6 * * *', retention: 5, s3Retention: 10, targetId: 'b1' }, 'u1')
    // The audit names the target, never its keys.
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('SK')
  })

  it('takes the Secret out when the snapshots stay on the servers', async () => {
    await callRoute(PUT, { method: 'PUT', params, body: { ...settingsBody, targetId: null } })
    expect(m.del).toHaveBeenCalled()
    expect(m.write).not.toHaveBeenCalled()
    expect(m.apply).toHaveBeenCalledWith('run-1', { scheduleCron: '0 */6 * * *', retention: 5, s3: false })
  })

  it('refuses what a node could not take, a Secret it did not write, and records nothing the orchestrator refused', async () => {
    for (const b of [{ ...settingsBody, scheduleCron: '@daily' }, { ...settingsBody, scheduleCron: '0 0 * * *; reboot' }, { ...settingsBody, retention: 0 }]) {
      expect((await callRoute(PUT, { method: 'PUT', params, body: b })).status).toBe(400)
    }
    m.write.mockResolvedValueOnce({ ok: false, conflict: true })
    expect(await readJson(await callRoute(PUT, { method: 'PUT', params, body: settingsBody }))).toEqual({ error: 'secret_conflict' })
    m.apply.mockResolvedValueOnce({ ok: false, error: 'Orchestrator 409: {"code":"run_not_changeable","error":"busy"}' })
    expect((await callRoute(PUT, { method: 'PUT', params, body: settingsBody })).status).toBe(409)
    expect(m.save).not.toHaveBeenCalled()
  })

  it('needs k8s.manage on the cluster', async () => {
    m.clusterPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(PUT, { method: 'PUT', params, body: settingsBody })).status).toBe(403)
    expect((await callRoute(SNAPSHOT, { method: 'POST', params })).status).toBe(403)
    expect(m.write).not.toHaveBeenCalled()
    expect(m.snapshot).not.toHaveBeenCalled()
  })
})

describe('PUT etcd settings: the organization\'s storages', () => {
  it('lets only whoever manages Kubernetes in the organization put a storage\'s keys into the cluster', async () => {
    m.tenantPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(PUT, { method: 'PUT', params, body: settingsBody })).status).toBe(403)
    expect(m.write).not.toHaveBeenCalled()
    expect(m.tenantPerm).toHaveBeenCalledWith('k8s.manage')
    // Without a storage, the cluster's managers set the schedule alone.
    m.tenantPerm.mockClear()
    expect((await callRoute(PUT, { method: 'PUT', params, body: { ...settingsBody, targetId: null } })).status).toBe(202)
    expect(m.tenantPerm).not.toHaveBeenCalled()
  })
})

describe('POST snapshot', () => {
  it('takes one now on a deployed k3s or RKE2 cluster, on the server only unless S3 is asked, and audits where', async () => {
    expect((await callRoute(SNAPSHOT, { method: 'POST', params })).status).toBe(202)
    expect(m.snapshot).toHaveBeenCalledWith('run-1', 'pxc-manual', false)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ resourceType: 'kubernetesEtcdSnapshot', status: 'success', details: { name: 'pxc-manual', s3: null } })
    m.cluster.mockResolvedValue(row({ source: 'imported', provisioningRunId: null }))
    expect((await callRoute(SNAPSHOT, { method: 'POST', params })).status).toBe(409)
  })

  it('copies it to the S3 target of the cluster settings when asked', async () => {
    m.settings.mockResolvedValue({ ...settingsBody, target: { id: 'b1', name: 'Lab MinIO' }, updatedAt: '2026-12-10T10:00:00Z' })
    expect((await callRoute(SNAPSHOT, { method: 'POST', params, body: { s3: true } })).status).toBe(202)
    expect(m.snapshot).toHaveBeenCalledWith('run-1', 'pxc-manual', true)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ details: { name: 'pxc-manual', s3: 'Lab MinIO' } })
  })

  it('refuses S3 when the cluster has no S3 target', async () => {
    const res = await callRoute(SNAPSHOT, { method: 'POST', params, body: { s3: true } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'no_target' })
    expect(m.snapshot).not.toHaveBeenCalled()
  })
})

describe('POST restore', () => {
  const restore = (over: Record<string, unknown> = {}) => callRoute(RESTORE, { method: 'POST', params, body: { snapshot: 'local-1', confirm: 'helm-recette', password: 'pw', totpCode: '123456', ...over } })

  it('restores a local snapshot by the name the cluster recorded, after both factors', async () => {
    expect((await restore()).status).toBe(202)
    expect(m.reauth).toHaveBeenCalledWith('u1', 'hash', expect.objectContaining({ totpCode: '123456' }))
    expect(m.restore).toHaveBeenCalledWith('run-1', 'pxc-manual-srv-1-1765', null)
  })

  it('restores a local snapshot only from the first server, where the restore runs', async () => {
    m.list.mockResolvedValue({ ok: true, value: { snapshots: [{ ...snaps[0], id: 'local-2', node: 'srv-2' }], truncated: false } })
    expect(await readJson(await restore({ snapshot: 'local-2' }))).toEqual({ error: 'snapshot_not_on_first_server' })
    expect(m.restore).not.toHaveBeenCalled()
  })

  it('hands the target of the cluster, under its folder, for an S3 snapshot', async () => {
    m.settings.mockResolvedValue({ target: { id: 'b1' } })
    expect((await restore({ snapshot: 's3-1' })).status).toBe(202)
    expect(m.restore).toHaveBeenCalledWith('run-1', 'etcd-snapshot-srv-1-1764', expect.objectContaining({ folder: 'proxcenter/helm-recette-c1', secretKey: 'SK' }))
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('SK')
  })

  it('refuses without the name typed again, without two-factor, on a wrong code, or a snapshot the cluster does not hold', async () => {
    expect(await readJson(await restore({ confirm: 'helm' }))).toEqual({ error: 'confirm_mismatch' })
    m.user.mockResolvedValueOnce({ password: 'hash', totpEnabled: false })
    expect((await restore()).status).toBe(403)
    m.reauth.mockResolvedValueOnce(false)
    expect((await restore()).status).toBe(401)
    expect((await restore({ snapshot: '/etc/shadow' })).status).toBe(404)
    m.principal.mockResolvedValueOnce({ ok: true, principal: { kind: 'token', userId: null } })
    expect((await restore()).status).toBe(403)
    expect(m.restore).not.toHaveBeenCalled()
    expect(m.audit.mock.calls.every(c => c[0].status === 'failure')).toBe(true)
  })

  it('needs backup.restore too', async () => {
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await restore()).status).toBe(403)
    expect(m.perm).toHaveBeenCalledWith('backup.restore')
    expect(m.reauth).not.toHaveBeenCalled()
  })
})

describe('DELETE snapshot', () => {
  const del = (id: string) => callRoute(DELETE_SNAPSHOT, { method: 'DELETE', params, searchParams: { id } })

  it('deletes a file on its server with the distribution, leaving its S3 copy', async () => {
    expect((await del('local-1')).status).toBe(200)
    expect(m.localDelete).toHaveBeenCalledWith('run-1', 'srv-1', 'pxc-manual-srv-1-1765')
    expect(m.s3Delete).not.toHaveBeenCalled()
  })

  it('deletes an S3 object under the cluster\'s folder, leaving the file on the server, and audits it', async () => {
    m.settings.mockResolvedValue({ target: { id: 'b1' } })
    expect((await del('s3-1')).status).toBe(200)
    expect(m.s3Delete).toHaveBeenCalledWith(expect.objectContaining({ endpoint: '10.42.0.150:9000' }), 'proxcenter/helm-recette-c1/etcd-snapshot-srv-1-1764', expect.any(Date), {})
    expect(m.s3guard).toHaveBeenCalledWith('10.42.0.150:9000')
    expect(m.localDelete).not.toHaveBeenCalled()
    expect(m.remove).toHaveBeenCalledWith({ clusterId: 'c1' }, 's3-1')
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'delete', status: 'success', details: { snapshot: 'etcd-snapshot-srv-1-1764', location: 's3' } })
  })

  it('never sends the DELETE to an endpoint the tenant guard refuses, and passes the guard on', async () => {
    m.settings.mockResolvedValue({ target: { id: 'b1' } })
    m.s3guard.mockResolvedValueOnce({ guard: {}, blocked: true })
    const r = await del('s3-1')
    expect(r.status).toBe(502)
    expect(await readJson(r)).toEqual({ error: 'delete_failed', code: 's3_blocked' })
    expect(m.s3Delete).not.toHaveBeenCalled()
    expect(m.remove).not.toHaveBeenCalled()
    const blockAlso = () => true
    m.s3guard.mockResolvedValueOnce({ guard: { blockAlso }, blocked: false })
    await del('s3-1')
    expect(m.s3Delete.mock.calls[0][3]).toEqual({ blockAlso })
  })

  it('keeps the record when the copy could not be deleted', async () => {
    m.settings.mockResolvedValue({ target: { id: 'b1' } })
    m.s3Delete.mockResolvedValue({ ok: false, code: 'auth_failed' })
    expect((await del('s3-1')).status).toBe(502)
    m.localDelete.mockResolvedValue({ ok: false, error: 'Orchestrator 409: {"code":"run_not_changeable"}' })
    expect((await del('local-1')).status).toBe(502)
    expect(m.remove).not.toHaveBeenCalled()
  })

  it('needs backup.delete, and refuses a name the cluster does not list', async () => {
    expect((await del('kube-system-secret')).status).toBe(404)
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await del('s3-1')).status).toBe(403)
    expect(m.perm).toHaveBeenCalledWith('backup.delete')
    expect(m.remove).not.toHaveBeenCalled()
  })
})

describe('GET etcd: a cluster that does not answer', () => {
  it('lists its S3 copies from the bucket and offers a rebuild onto its VMs', async () => {
    m.list.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    m.settings.mockResolvedValue(settingsView)
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: 'etcd-snapshot', progress: 100, layout } } })
    const body = await readJson(await callRoute(GET, { params }))
    expect(body).toMatchObject({
      name: 'helm-recette', snapshots: null, snapshotsError: 'unreachable', s3Snapshots: s3Snaps, s3Error: null,
      rebuild: { allowed: true, nodes: [{ name: 'srv-1', vmid: 101, role: 'server' }, { name: 'srv-2', vmid: 102, role: 'server' }, { name: 'agt-1', vmid: 201, role: 'agent' }] },
    })
    expect(m.s3list).toHaveBeenCalledWith('t1', { id: 'c1', name: 'helm-recette' }, 'b1', ['srv-1', 'srv-2', 'agt-1'])
    // Both rights on the connection: the VMs are destroyed and created again.
    expect(m.provision.mock.calls).toEqual([['t1', 'pve-1', 'create'], ['t1', 'pve-1', 'delete']])
  })

  it('reads S3 only when the cluster does not answer, and says why the copies could not be read', async () => {
    m.settings.mockResolvedValue(settingsView)
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: '', progress: 100, layout } } })
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ s3Snapshots: null, s3Error: null })
    expect(m.s3list).not.toHaveBeenCalled()
    m.list.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    m.s3list.mockResolvedValue({ ok: false, code: 'auth_failed' })
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ s3Snapshots: null, s3Error: 'auth_failed' })
  })

  const rebuildAllowed = async () => ((await readJson(await callRoute(GET, { params }))) as { rebuild: { allowed: boolean } }).rebuild.allowed

  it('offers no rebuild without the tokens, the S3 target, the restore right or the connection rights', async () => {
    m.settings.mockResolvedValue(settingsView)
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: '', progress: 100, layout: { ...layout, changeable: false } } } })
    expect((await rebuildAllowed())).toBe(false)
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: '', progress: 100, layout } } })
    m.provision.mockImplementation(async (_t: string, _c: string, action: string) => (action === 'delete' ? new Response(null, { status: 403 }) : null))
    expect((await rebuildAllowed())).toBe(false)
    m.provision.mockResolvedValue(null)
    m.perm.mockImplementation(async (p: string) => (p === 'backup.restore' ? new Response(null, { status: 403 }) : null))
    expect((await rebuildAllowed())).toBe(false)
    m.perm.mockResolvedValue(null)
    m.settings.mockResolvedValue({ ...settingsView, target: null })
    expect((await rebuildAllowed())).toBe(false)
  })
})

describe('POST rebuild', () => {
  const call = (body: Record<string, unknown>) => callRoute(REBUILD, { params, method: 'POST', body: { snapshot: 'etcd-snapshot-srv-1-1764', confirm: 'helm-recette', password: 'pw', totpCode: '123456', ...body } })
  beforeEach(() => {
    m.settings.mockResolvedValue(settingsView)
    m.run.mockResolvedValue({ ok: true, value: { run: { status: 'completed', phase: '', progress: 100, layout } } })
  })

  it('rebuilds from an S3 snapshot the bucket lists, with the target under the cluster folder and the settings, after both factors', async () => {
    const res = await call({})
    expect(res.status).toBe(202)
    expect(m.rebuild).toHaveBeenCalledWith('run-1', 'etcd-snapshot-srv-1-1764',
      { endpoint: '10.42.0.150:9000', bucket: 'k8s-backups', folder: 'proxcenter/helm-recette-c1', region: '', accessKey: 'AK', secretKey: 'SK', insecure: true, skipTlsVerify: false },
      { scheduleCron: '0 */6 * * *', retention: 5, s3: true })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'restore', status: 'success', details: { snapshot: 'etcd-snapshot-srv-1-1764', mode: 'new-nodes', vms: [101, 102, 201] } }))
    // Neither the keys nor the cluster: only the bucket names the snapshot.
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('SK')
    expect(m.list).not.toHaveBeenCalled()
  })

  it('refuses without the name typed again, two-factor, the right code, the tokens, the connection rights, the target, or a snapshot the bucket lists', async () => {
    const refused = async (body: Record<string, unknown>, status: number, error: string) => {
      const res = await call(body)
      expect(res.status).toBe(status)
      expect(await readJson(res)).toEqual({ error })
    }
    await refused({ confirm: 'other' }, 400, 'confirm_mismatch')
    m.user.mockResolvedValueOnce({ password: 'hash', totpEnabled: false })
    await refused({}, 403, 'two_factor_required')
    m.reauth.mockResolvedValueOnce(false)
    await refused({}, 401, 'reauth_failed')
    m.run.mockResolvedValueOnce({ ok: true, value: { run: { status: 'completed', layout: { ...layout, changeable: false } } } })
    await refused({}, 409, 'workers_not_changeable')
    m.run.mockResolvedValueOnce({ ok: false })
    await refused({}, 409, 'cluster_layout_unavailable')
    m.provision.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await refused({}, 403, 'connection_rights_required')
    m.settings.mockResolvedValueOnce(null)
    await refused({}, 409, 'target_not_found')
    m.s3list.mockResolvedValueOnce({ ok: false, code: 'timeout' })
    await refused({}, 502, 's3_unreachable')
    await refused({ snapshot: '../../etc/shadow' }, 404, 'snapshot_not_found')
    expect(m.rebuild).not.toHaveBeenCalled()
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: expect.objectContaining({ mode: 'new-nodes', error: 'confirm_mismatch' }) }))
  })

  it('needs k8s.manage on the cluster and backup.restore, and a deployed k3s or RKE2 cluster', async () => {
    m.clusterPerm.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await call({})).status).toBe(403)
    m.perm.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await call({})).status).toBe(403)
    m.cluster.mockResolvedValueOnce(row({ distro: 'talos' }))
    expect((await call({})).status).toBe(409)
    expect(m.rebuild).not.toHaveBeenCalled()
  })

  it('passes on the orchestrator\'s refusal code', async () => {
    m.rebuild.mockResolvedValueOnce({ ok: false, error: 'Orchestrator 409: {"error":"busy","code":"connection_busy"}' })
    const res = await call({})
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'connection_busy' })
  })
})
