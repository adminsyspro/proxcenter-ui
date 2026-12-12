import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  clusterPerm: vi.fn(), tenantPerm: vi.fn(), perm: vi.fn(), getBackup: vi.fn(), deleteSettings: vi.fn(), cluster: vi.fn(), principal: vi.fn(), audit: vi.fn(),
  settings: vi.fn(), save: vi.fn(), target: vi.fn(), install: vi.fn(), operation: vi.fn(),
  detect: vi.fn(), secret: vi.fn(), backups: vi.fn(), schedules: vi.fn(), restores: vi.fn(), namespaces: vi.fn(),
  createBackup: vi.fn(), deleteBackup: vi.fn(), upsertSchedule: vi.fn(), deleteSchedule: vi.fn(), createRestore: vi.fn(),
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
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))
vi.mock('@/lib/backups/targets', () => ({ getTargetWithSecret: (...a: unknown[]) => m.target(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ startHelmInstall: (...a: unknown[]) => m.install(...a), getHelmOperation: (...a: unknown[]) => m.operation(...a) }))
vi.mock('@/lib/k8s/velero/settings', () => ({ getVeleroSettings: (...a: unknown[]) => m.settings(...a), saveVeleroSettings: (...a: unknown[]) => m.save(...a), deleteVeleroSettings: (...a: unknown[]) => m.deleteSettings(...a) }))
vi.mock('@/lib/k8s/velero/ops', () => ({
  detectVelero: (...a: unknown[]) => m.detect(...a), writeVeleroSecret: (...a: unknown[]) => m.secret(...a),
  listBackups: (...a: unknown[]) => m.backups(...a), getBackup: (...a: unknown[]) => m.getBackup(...a), listSchedules: (...a: unknown[]) => m.schedules(...a), listRestores: (...a: unknown[]) => m.restores(...a),
  listNamespaceNames: (...a: unknown[]) => m.namespaces(...a),
  createBackup: (...a: unknown[]) => m.createBackup(...a), requestBackupDeletion: (...a: unknown[]) => m.deleteBackup(...a),
  upsertSchedule: (...a: unknown[]) => m.upsertSchedule(...a), deleteSchedule: (...a: unknown[]) => m.deleteSchedule(...a),
  createRestore: (...a: unknown[]) => m.createRestore(...a),
}))

import { GET, PUT } from './route'
import { DELETE as DELETE_BACKUP, POST as BACKUP } from './backups/route'
import { DELETE as DELETE_SCHEDULE, PUT as SCHEDULE } from './schedules/route'
import { POST as RESTORE } from './restores/route'

const params = { id: 'c1' }
const row = (over: Record<string, unknown> = {}) => ({ row: { id: 'cmxhm1e5m0000w7sevlk2bgjl', name: 'helm-recette', distro: 'k3s', source: 'imported', credentialVersion: 1, ...over }, credential: { kind: 'cred' } })
const target = { id: 'b1', name: 'Lab SeaweedFS', endpoint: 's3.lab:9000', bucket: 'k8s', folder: 'proxcenter', region: '', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }
const backups = [{ name: 'pxc-1', phase: 'Completed', namespaces: ['shop'] }]
const installed = { status: 'installed', operationId: 'op-1', error: null, target: { id: 'b1', name: 'Lab SeaweedFS' }, updatedAt: '' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusterPerm.mockResolvedValue(null)
  m.tenantPerm.mockResolvedValue(null)
  m.getBackup.mockImplementation(async (_i: unknown, name: string) => ({ ok: true, value: name === 'pxc-1' ? { name: 'pxc-1', phase: 'Completed', namespaces: ['shop'] } : null }))
  m.perm.mockResolvedValue(null)
  m.cluster.mockResolvedValue(row())
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1' } })
  m.audit.mockResolvedValue('a1')
  m.settings.mockResolvedValue(installed)
  m.target.mockResolvedValue(target)
  m.secret.mockResolvedValue({ ok: true, value: { created: true } })
  m.install.mockResolvedValue({ ok: true, value: { id: 'op-2', status: 'running' } })
  m.detect.mockResolvedValue({ ok: true, value: { present: 'proxcenter', ready: true, version: 'v1.18.2', location: { phase: 'Available', message: null } } })
  m.backups.mockResolvedValue({ ok: true, value: backups })
  m.schedules.mockResolvedValue({ ok: true, value: [] })
  m.restores.mockResolvedValue({ ok: true, value: [] })
  m.namespaces.mockResolvedValue({ ok: true, value: ['db', 'shop'] })
  for (const f of [m.createBackup, m.deleteBackup, m.upsertSchedule, m.deleteSchedule, m.createRestore]) f.mockResolvedValue({ ok: true, value: {} })
})

describe('GET velero', () => {
  it('gives Velero\'s state, the backups, schedules, restores and namespaces, on an imported cluster too', async () => {
    const body = (await readJson(await callRoute(GET, { params }))) as any
    expect(body).toMatchObject({ present: 'proxcenter', ready: true, version: 'v1.18.2', location: { phase: 'Available' }, backups, schedules: [], restores: [], namespaces: ['db', 'shop'], canManage: true, canRestore: true, canDelete: true })
    expect(body.settings).toMatchObject({ status: 'installed', target: { name: 'Lab SeaweedFS' } })
  })

  it('follows the install until the Helm operation ends, and records its outcome', async () => {
    m.settings.mockResolvedValue({ ...installed, status: 'installing', operationId: 'op-2' })
    m.operation.mockResolvedValue({ ok: true, value: { id: 'op-2', status: 'failed', error: 'image pull failed' } })
    const body = (await readJson(await callRoute(GET, { params }))) as any
    expect(m.save).toHaveBeenCalledWith('t1', 'c1', { targetId: 'b1', status: 'failed', operationId: 'op-2', error: 'image pull failed' }, null)
    expect(body.settings).toMatchObject({ status: 'failed', error: 'image pull failed' })
  })

  it('reads no backups of a Velero installed elsewhere, nor of a cluster without Velero', async () => {
    m.detect.mockResolvedValue({ ok: true, value: { present: 'foreign', ready: true, version: 'v1.16.0', location: null } })
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ present: 'foreign', backups: null })
    expect(m.backups).not.toHaveBeenCalled()
  })

  it('needs the whole cluster and backup.view', async () => {
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(GET, { params })).status).toBe(403)
    expect(m.detect).not.toHaveBeenCalled()
  })
})

describe('PUT velero (install on a storage)', () => {
  const install = (body: Record<string, unknown> = { targetId: 'b1' }) => callRoute(PUT, { method: 'PUT', params, body })

  it('writes the keys into the cluster first, then installs the brick pointed at the cluster folder', async () => {
    expect((await install()).status).toBe(202)
    expect(m.secret).toHaveBeenCalledWith({ clusterId: 'c1' }, '[default]\naws_access_key_id=AK\naws_secret_access_key=SK\n')
    expect(m.install).toHaveBeenCalledWith('c1', { kind: 'cred' }, 'velero', expect.objectContaining({
      configuration: expect.objectContaining({ backupStorageLocation: [expect.objectContaining({ bucket: 'k8s', prefix: 'proxcenter/helm-recette-c1/velero' })] }),
    }), [])
    expect(m.save).toHaveBeenCalledWith('t1', 'c1', { targetId: 'b1', status: 'installing', operationId: 'op-2', error: null }, 'u1')
    expect(JSON.stringify(m.audit.mock.calls)).not.toMatch(/"SK"|"AK"/)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ resourceType: 'kubernetesVelero', status: 'success', details: { target: 'Lab SeaweedFS' } })
  })

  it('leaves a Velero installed elsewhere, a Secret it did not write, and an install under way alone', async () => {
    m.detect.mockResolvedValue({ ok: true, value: { present: 'foreign', ready: true, version: null, location: null } })
    expect(await readJson(await install())).toEqual({ error: 'velero_foreign' })
    m.detect.mockResolvedValue({ ok: true, value: { present: 'absent', ready: false, version: null, location: null } })
    m.secret.mockResolvedValue({ ok: false, conflict: true })
    expect(await readJson(await install())).toEqual({ error: 'secret_conflict' })
    m.settings.mockResolvedValue({ ...installed, status: 'installing', operationId: 'op-2' })
    m.operation.mockResolvedValue({ ok: true, value: { id: 'op-2', status: 'running' } })
    expect(await readJson(await install())).toEqual({ error: 'velero_busy' })
    expect(m.install).not.toHaveBeenCalled()
  })

  it('refuses a storage of another tenant, a missing one, and needs k8s.manage', async () => {
    m.target.mockResolvedValue(null)
    expect((await install()).status).toBe(404)
    expect((await install({})).status).toBe(400)
    m.clusterPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await install()).status).toBe(403)
    expect(m.secret).not.toHaveBeenCalled()
  })
})

describe('backups', () => {
  it('takes one now of existing namespaces, with a generated name and a retention in days', async () => {
    const res = await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: ['shop'], retentionDays: 30 } })
    expect(res.status).toBe(201)
    expect(m.createBackup).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: expect.stringMatching(/^pxc-\d{8}-\d{6}-[a-z0-9]{4}$/), namespaces: ['shop'], ttlHours: 720 })
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'create', resourceType: 'kubernetesVeleroBackup', details: { namespaces: ['shop'] } })
  })

  it('refuses unknown namespaces, none, a retention out of bounds, and a Velero that is not ProxCenter\'s', async () => {
    expect((await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: ['nope'], retentionDays: 30 } })).status).toBe(400)
    expect((await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: [], retentionDays: 30 } })).status).toBe(400)
    expect((await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: ['shop'], retentionDays: 0 } })).status).toBe(400)
    m.detect.mockResolvedValue({ ok: true, value: { present: 'foreign', ready: true, version: null, location: null } })
    expect((await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: ['shop'], retentionDays: 30 } })).status).toBe(409)
    expect(m.createBackup).not.toHaveBeenCalled()
  })

  it('deletes one the cluster lists, with backup.delete', async () => {
    expect((await callRoute(DELETE_BACKUP, { method: 'DELETE', params, url: 'http://x/?name=pxc-1' })).status).toBe(202)
    expect(m.deleteBackup).toHaveBeenCalledWith({ clusterId: 'c1' }, 'pxc-1')
    expect((await callRoute(DELETE_BACKUP, { method: 'DELETE', params, url: 'http://x/?name=other' })).status).toBe(404)
    m.perm.mockImplementation(async (p: string) => (p === 'backup.delete' ? new Response(null, { status: 403 }) : null))
    expect((await callRoute(DELETE_BACKUP, { method: 'DELETE', params, url: 'http://x/?name=pxc-1' })).status).toBe(403)
  })
})

describe('schedules', () => {
  it('saves one with a valid cron, existing namespaces and a slug name; deletes it', async () => {
    expect((await callRoute(SCHEDULE, { method: 'PUT', params, body: { name: 'Shop daily', cron: '0 0 * * *', namespaces: ['shop'], retentionDays: 7, paused: false } })).status).toBe(200)
    expect(m.upsertSchedule).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: 'pxc-shop-daily', cron: '0 0 * * *', namespaces: ['shop'], ttlHours: 168, paused: false })
    expect((await callRoute(SCHEDULE, { method: 'PUT', params, body: { name: 'x', cron: 'rm -rf', namespaces: ['shop'], retentionDays: 7 } })).status).toBe(400)
    expect((await callRoute(DELETE_SCHEDULE, { method: 'DELETE', params, url: 'http://x/?name=pxc-shop-daily' })).status).toBe(200)
    expect(m.deleteSchedule).toHaveBeenCalledWith({ clusterId: 'c1' }, 'pxc-shop-daily')
    expect((await callRoute(DELETE_SCHEDULE, { method: 'DELETE', params, url: 'http://x/?name=a%20b' })).status).toBe(400)
  })
})

describe('restores', () => {
  const restore = (over: Record<string, unknown> = {}) => callRoute(RESTORE, { method: 'POST', params, body: { backup: 'pxc-1', namespaces: ['shop'], mapping: { shop: 'shop-restore' }, confirm: 'pxc-1', ...over } })

  it('restores namespaces of a listed backup, under a valid new name, once its name is typed again', async () => {
    expect((await restore()).status).toBe(201)
    expect(m.createRestore).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: expect.stringMatching(/^pxc-restore-\d{8}-\d{6}-[a-z0-9]{4}$/), backup: 'pxc-1', namespaces: ['shop'], mapping: { shop: 'shop-restore' } })
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'restore', resourceType: 'kubernetesVeleroBackup', details: { backup: 'pxc-1', mapping: { shop: 'shop-restore' } } })
  })

  it('refuses without the name typed again, a namespace not in the backup, a bad target name, and without backup.restore', async () => {
    expect((await restore({ confirm: 'nope' })).status).toBe(400)
    expect((await restore({ namespaces: ['db'], mapping: {} })).status).toBe(400)
    expect((await restore({ mapping: { shop: 'Bad_Name' } })).status).toBe(400)
    expect((await restore({ backup: 'gone', confirm: 'gone' })).status).toBe(404)
    m.perm.mockImplementation(async (p: string) => (p === 'backup.restore' ? new Response(null, { status: 403 }) : null))
    expect((await restore()).status).toBe(403)
    expect(m.createRestore).not.toHaveBeenCalled()
  })
})

describe('review fixes', () => {
  it('records an install whose Helm operation was lost as installed when Velero runs, and forgets Velero uninstalled meanwhile', async () => {
    m.settings.mockResolvedValue({ ...installed, status: 'installing', operationId: 'op-2' })
    m.operation.mockResolvedValue({ ok: false, status: 404, code: 'not_found', error: 'gone' })
    await callRoute(GET, { params })
    expect(m.save).toHaveBeenCalledWith('t1', 'c1', { targetId: 'b1', status: 'installed', operationId: 'op-2', error: null }, null)
    m.save.mockClear()
    m.settings.mockResolvedValue(installed)
    m.detect.mockResolvedValue({ ok: true, value: { present: 'absent', ready: false, version: null, location: null } })
    const body = (await readJson(await callRoute(GET, { params }))) as any
    expect(m.deleteSettings).toHaveBeenCalledWith('c1')
    expect(body.settings).toBeNull()
  })

  it('lets only whoever manages Kubernetes in the organization put one of its storages into a cluster', async () => {
    m.tenantPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(PUT, { method: 'PUT', params, body: { targetId: 'b1' } })).status).toBe(403)
    expect(m.secret).not.toHaveBeenCalled()
  })

  it('audits a Secret it could not write', async () => {
    m.secret.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect((await callRoute(PUT, { method: 'PUT', params, body: { targetId: 'b1' } })).status).toBe(502)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { target: 'Lab SeaweedFS', error: 'forbidden' } })
  })

  it('says a backup name already taken, not an unreachable cluster', async () => {
    m.createBackup.mockResolvedValue({ ok: false, errorCode: 'conflict' })
    const res = await callRoute(BACKUP, { method: 'POST', params, body: { namespaces: ['shop'], retentionDays: 30 } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toMatchObject({ error: 'already_exists' })
  })

  it('refuses to delete a backup under way, and to restore one that did not complete', async () => {
    m.getBackup.mockResolvedValue({ ok: true, value: { name: 'pxc-1', phase: 'InProgress', namespaces: ['shop'] } })
    expect(await readJson(await callRoute(DELETE_BACKUP, { method: 'DELETE', params, url: 'http://x/?name=pxc-1' }))).toEqual({ error: 'backup_busy' })
    m.getBackup.mockResolvedValue({ ok: true, value: { name: 'pxc-1', phase: 'Failed', namespaces: ['shop'] } })
    expect(await readJson(await callRoute(RESTORE, { method: 'POST', params, body: { backup: 'pxc-1', namespaces: ['shop'], mapping: {}, confirm: 'pxc-1' } }))).toEqual({ error: 'backup_not_restorable' })
    expect(m.deleteBackup).not.toHaveBeenCalled()
    expect(m.createRestore).not.toHaveBeenCalled()
  })

  it('never restores into Velero\'s or the system\'s namespaces, nor two namespaces into one', async () => {
    m.getBackup.mockResolvedValue({ ok: true, value: { name: 'pxc-1', phase: 'Completed', namespaces: ['shop', 'db'] } })
    const restore = (mapping: Record<string, string>) => callRoute(RESTORE, { method: 'POST', params, body: { backup: 'pxc-1', namespaces: ['shop', 'db'], mapping, confirm: 'pxc-1' } })
    expect((await restore({ shop: 'velero' })).status).toBe(400)
    expect((await restore({ shop: 'kube-system' })).status).toBe(400)
    expect((await restore({ shop: 'same', db: 'same' })).status).toBe(400)
    expect((await restore({ shop: 'db' })).status).toBe(400)
    expect(m.createRestore).not.toHaveBeenCalled()
  })

  it('refuses a new schedule whose name is taken, instead of replacing it', async () => {
    m.schedules.mockResolvedValue({ ok: true, value: [{ name: 'pxc-daily' }] })
    const res = await callRoute(SCHEDULE, { method: 'PUT', params, body: { name: 'Daily', cron: '0 0 * * *', namespaces: ['shop'], retentionDays: 7, create: true } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'schedule_exists' })
    expect(m.upsertSchedule).not.toHaveBeenCalled()
  })

  it('says whether the caller may choose the storage, which takes the organization-wide right', async () => {
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ canChooseStorage: true })
    m.tenantPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ canManage: true, canChooseStorage: false })
  })
})
